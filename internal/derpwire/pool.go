// Package derpwire adapts the pinned upstream DERP wire implementation. It contains
// no Tailscale control client: relay URLs, admission and policy belong to NeroNet.
package derpwire

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"math/rand/v2"
	"net"
	"net/url"
	"sync"
	"sync/atomic"
	"time"

	"go4.org/mem"
	"tailscale.com/derp"
	"tailscale.com/derp/derphttp"
	"tailscale.com/net/netmon"
	"tailscale.com/types/key"
	"tailscale.com/types/logger"

	"github.com/sovereign/proxy/v4/pkg/sockmark"
)

const Capability = "derp-v2"

var ErrUnavailable = errors.New("DERP: authenticated relay unavailable")

type Relay struct {
	ID  string `json:"id"`
	URL string `json:"url"`
}
type Handler func(relay string, source [32]byte, packet []byte)

// unsentToRelay is how much waits in the kernel towards a relay before a sender has to wait: 5 ms at 200 Mbit/s.
const unsentToRelay = 128 << 10

type session struct {
	relay  Relay
	client *derphttp.Client
	cancel context.CancelFunc
	ready  bool
	out    chan outgoing
	wanted chan struct{} // somebody had a packet for this relay while it could not be used
	heard  atomic.Int64  // when the relay last said anything, on the clock of Pool.now
	asked  atomic.Bool   // it owes an answer
}

// outgoing is one packet on its way to a relay.
type outgoing struct {
	dest   key.NodePublic
	packet []byte
	at     time.Time
}

// A sender does not wait for the relay connection: WireGuard would keep reading from the interface into its own queues,
// which hold far more than a relay carries in a second, and every new packet would wait behind all of it. Packets wait
// here instead, and one that waited longer than outgoingAge is dropped, which is how TCP learns that the line is full.
const (
	outgoingQueue = 2048
	outgoingAge   = 50 * time.Millisecond
)

// Pool owns one connection per local identity and relay. All peers share it; opening
// a per-peer connection would register the same identity repeatedly at the relay.
type Pool struct {
	mu       sync.Mutex
	private  key.NodePrivate
	tls      *tls.Config
	logf     logger.Logf
	handler  Handler
	monitor  *netmon.Monitor
	ctx      context.Context
	cancel   context.CancelFunc
	relays   []Relay
	sessions map[string]*session
	wg       sync.WaitGroup
	closed   bool
	started  time.Time
}

func NewPool(private [32]byte, roots *tls.Config, handler Handler, logf func(string, ...any)) (*Pool, error) {
	if private == ([32]byte{}) {
		return nil, errors.New("DERP: private identity is required")
	}
	if roots != nil && roots.InsecureSkipVerify {
		return nil, errors.New("DERP: TLS verification cannot be disabled")
	}
	if logf == nil {
		logf = func(string, ...any) {}
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &Pool{private: key.NodePrivateFromRaw32(mem.B(private[:])), tls: roots, logf: logf, handler: handler, monitor: netmon.NewStatic(), ctx: ctx, cancel: cancel, sessions: map[string]*session{}, started: time.Now()}, nil
}

// Configure replaces the permitted relay set. The first two are receiver homes;
// other relays are opened lazily when a destination advertises a home there.
func (p *Pool) Configure(relays []Relay) error {
	if len(relays) > 32 {
		return errors.New("DERP: too many relays")
	}
	seen := map[string]bool{}
	for _, r := range relays {
		u, err := url.Parse(r.URL)
		if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || r.ID == "" || seen[r.ID] {
			return fmt.Errorf("DERP: invalid or duplicate HTTPS relay %q", r.ID)
		}
		seen[r.ID] = true
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return errors.New("DERP: closed")
	}
	p.relays = append([]Relay(nil), relays...)
	for id, s := range p.sessions {
		keep := false
		for _, r := range relays {
			if r == s.relay {
				keep = true
				break
			}
		}
		if !keep {
			s.cancel()
			_ = s.client.Close()
			delete(p.sessions, id)
		}
	}
	for _, r := range relays[:min(2, len(relays))] {
		if _, err := p.ensureLocked(r.ID); err != nil {
			return err
		}
	}
	return nil
}

func (p *Pool) ensureLocked(id string) (*session, error) {
	if p.closed {
		return nil, ErrUnavailable
	}
	if s := p.sessions[id]; s != nil {
		return s, nil
	}
	var relay Relay
	for _, r := range p.relays {
		if r.ID == id {
			relay = r
			break
		}
	}
	if relay.ID == "" {
		return nil, ErrUnavailable
	}
	c, err := derphttp.NewClient(p.private, relay.URL, p.logf, p.monitor)
	if err != nil {
		return nil, err
	}
	if p.tls != nil {
		c.TLSConfig = p.tls.Clone()
	}
	// The relay connection carries the service's packet mark when it has one (pkg/sockmark), as every other
	// socket of the app does, so that the kill switch lets it through. Without a mark this is a plain dial.
	c.SetURLDialer(func(ctx context.Context, network, addr string) (net.Conn, error) {
		c, err := dialRelay(ctx, network, addr)
		if err == nil {
			limitUnsent(c, unsentToRelay)
		}
		return c, err
	})
	ctx, cancel := context.WithCancel(p.ctx)
	c.BaseContext = func() context.Context { return ctx }
	s := &session{relay: relay, client: c, cancel: cancel, out: make(chan outgoing, outgoingQueue), wanted: make(chan struct{}, 1)}
	p.sessions[id] = s
	p.wg.Add(2)
	go p.read(ctx, s)
	go p.write(ctx, s)
	return s, nil
}

// A line can go dead without a word: a router that lost its own line, a provider's fault. The connection to the relay then
// looks open, and the kernel offers what was written again less and less often, so that after a minute without a line it may
// take another minute to notice that the line is back. So a relay that says nothing while it is being written to is asked
// for an answer, and one that owes it is dialled anew. Nothing is asked on a connection that carries nothing.
const (
	quietAfter = 3 * time.Second
	answerIn   = 5 * time.Second
)

// lookupHost is a variable for the tests. It takes the resolver at each call, because the app puts in its own after the start.
var lookupHost = func(ctx context.Context, host string) ([]string, error) {
	return net.DefaultResolver.LookupHost(ctx, host)
}

// dialRelay connects to whichever address of the relay answers first. Each has dialFor, and the next one is tried addressGap
// after the one before, or at once when that one failed.
func dialRelay(ctx context.Context, network, address string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	addresses, err := lookupHost(ctx, host)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	type result struct {
		c   net.Conn
		err error
	}
	results := make(chan result)
	dial := func(address string) {
		// A context of its own: the one below says that nobody waits for the result any more.
		once, cancel := context.WithTimeout(ctx, dialFor)
		defer cancel()
		c, err := sockmark.Dialer().DialContext(once, network, net.JoinHostPort(address, port))
		select {
		case results <- result{c, err}:
		case <-ctx.Done():
			if c != nil {
				_ = c.Close()
			}
		}
	}
	var errs error
	for next, open := 0, 0; next < len(addresses) || open > 0; {
		var gap <-chan time.Time
		if next < len(addresses) {
			go dial(addresses[next])
			next++
			open++
			gap = time.After(addressGap)
		}
		select {
		case <-ctx.Done():
			return nil, errors.Join(errs, ctx.Err())
		case <-gap:
		case r := <-results:
			if r.err == nil {
				return r.c, nil
			}
			open--
			errs = errors.Join(errs, r.err)
		}
	}
	return nil, errs
}

func (p *Pool) write(ctx context.Context, s *session) {
	defer p.wg.Done()
	for {
		select {
		case <-ctx.Done():
			return
		case o := <-s.out:
			// Only data is dropped for its age. A handshake or an answer to one is rare, and losing it costs seconds.
			if len(o.packet) > 0 && o.packet[0] == wireGuardData && time.Since(o.at) > outgoingAge {
				continue
			}
			// A failed write closes the connection; the reader then notices, and Send reports the relay as unavailable.
			if err := s.client.Send(o.dest, o.packet); err == nil && !p.heardSince(s, p.now()-quietAfter) {
				p.ask(s)
			}
		}
	}
}

// ask asks a quiet relay for an answer, and replaces the connection when none comes. The question itself may hang on a dead
// connection, so the answer is not waited for here.
func (p *Pool) ask(s *session) {
	if !s.asked.CompareAndSwap(false, true) {
		return
	}
	at := p.now()
	time.AfterFunc(answerIn, func() {
		s.asked.Store(false)
		if !p.heardSince(s, at) {
			p.replace(s)
		}
	})
	_ = s.client.SendPing([8]byte{})
}

// now is the time since the pool was made.
func (p *Pool) now() time.Duration { return time.Since(p.started) }

// heardSince says whether the relay said anything after at.
func (p *Pool) heardSince(s *session, at time.Duration) bool {
	return time.Duration(s.heard.Load()) > at
}

// replace puts a new connection in the place of s, unless s is already being connected again.
func (p *Pool) replace(s *session) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed || p.sessions[s.relay.ID] != s || !s.ready {
		return
	}
	p.logf("[DERP] relay %s does not answer: connecting again", s.relay.ID)
	p.dropLocked(s)
	if _, err := p.ensureLocked(s.relay.ID); err != nil {
		p.logf("[DERP] relay %s: %v", s.relay.ID, err)
	}
}

func (p *Pool) dropLocked(s *session) {
	s.cancel()
	go s.client.Close() // it may wait for a write to the dead connection
	delete(p.sessions, s.relay.ID)
}

// A relay that cannot be reached is tried again after retryFirst, then less and less often up to retryLast: each try costs
// a phone its radio and a relay that comes back a handshake with everybody. While there is something to send it waits no
// longer than retryWanted. A change of network starts afresh (Reconnect).
//
// A device that only waits for others has nothing to send and is the last one back, so retryLast counts for whoever calls it.
//
// The kernel asks a line for a connection at once and after 1, 3 and 7 seconds. On a dead line dialFor ends that early, and
// the next try begins with the short steps again. It counts for one address and not for finding the addresses of a name: a
// name server that is off costs 5 s before the next one is asked. The whole try has 10 s (derphttp).
const (
	retryFirst  = 500 * time.Millisecond
	retryWanted = 2 * time.Second
	retryLast   = 5 * time.Second
	dialFor     = 4 * time.Second
	addressGap  = 300 * time.Millisecond
)

// pause waits before the next try of a relay, and says whether there is to be one.
func (p *Pool) pause(ctx context.Context, s *session, wait time.Duration) bool {
	// Up to a quarter less, so that not every device comes back at once.
	wait -= rand.N(wait / 4)
	soon := min(wait, retryWanted-rand.N(retryWanted/4))
	select {
	case <-s.wanted: // by a packet from before this try
	default:
	}
	select {
	case <-ctx.Done():
		return false
	case <-time.After(soon):
	}
	select {
	case <-ctx.Done():
		return false
	case <-s.wanted:
	case <-time.After(wait - soon):
	}
	return true
}

func (p *Pool) read(ctx context.Context, s *session) {
	defer p.wg.Done()
	wait := retryFirst
	for ctx.Err() == nil {
		message, err := s.client.Recv()
		if err != nil {
			p.mu.Lock()
			s.ready = false
			p.mu.Unlock()
			if !p.pause(ctx, s, wait) {
				return
			}
			wait = min(2*wait, retryLast)
			continue
		}
		s.heard.Store(int64(p.now()))
		switch m := message.(type) {
		case derp.ServerInfoMessage:
			// Connect alone is insufficient: the server may reject admission after
			// the client's encrypted identity proof. ServerInfo confirms acceptance.
			wait = retryFirst
			p.mu.Lock()
			s.ready = true
			p.mu.Unlock()
		case derp.ReceivedPacket:
			if p.handler != nil {
				p.handler(s.relay.ID, m.Source.Raw32(), append([]byte(nil), m.Data...))
			}
		}
	}
}

// wireGuardData is the first byte of a WireGuard data message.
const wireGuardData = 4

// Send queues a packet for a peer at a relay. ErrUnavailable says that this relay cannot be used now. A packet dropped
// because the connection is full is not an error.
func (p *Pool) Send(id string, dest [32]byte, packet []byte) error {
	p.mu.Lock()
	s, err := p.ensureLocked(id)
	ready := err == nil && s.ready
	p.mu.Unlock()
	if !ready {
		if err == nil {
			select {
			case s.wanted <- struct{}{}:
			default:
			}
		}
		return ErrUnavailable
	}
	o := outgoing{key.NodePublicFromRaw32(mem.B(dest[:])), append([]byte(nil), packet...), time.Now()}
	select {
	case s.out <- o:
	default:
	}
	return nil
}

// Reconnect replaces every connection with a new one. After a change of network the old ones are dead, and nothing would
// say so until a write to them times out.
func (p *Pool) Reconnect() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return
	}
	ids := make([]string, 0, len(p.sessions))
	for id, s := range p.sessions {
		p.dropLocked(s)
		ids = append(ids, id)
	}
	for _, id := range ids {
		if _, err := p.ensureLocked(id); err != nil {
			p.logf("[DERP] relay %s: %v", id, err)
		}
	}
}

func (p *Pool) Homes() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	var homes []string
	for _, r := range p.relays[:min(2, len(p.relays))] {
		if s := p.sessions[r.ID]; s != nil && s.ready {
			homes = append(homes, r.ID)
		}
	}
	return homes
}

func (p *Pool) Connections() int { p.mu.Lock(); defer p.mu.Unlock(); return len(p.sessions) }

func (p *Pool) Close() error {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil
	}
	p.closed = true
	p.cancel()
	for _, s := range p.sessions {
		s.cancel()
		_ = s.client.Close()
	}
	p.mu.Unlock()
	p.wg.Wait()
	return p.monitor.Close()
}
