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
	return &Pool{private: key.NodePrivateFromRaw32(mem.B(private[:])), tls: roots, logf: logf, handler: handler, monitor: netmon.NewStatic(), ctx: ctx, cancel: cancel, sessions: map[string]*session{}}, nil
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
		c, err := sockmark.Dialer().DialContext(ctx, network, addr)
		if err == nil {
			limitUnsent(c, unsentToRelay)
		}
		return c, err
	})
	ctx, cancel := context.WithCancel(p.ctx)
	c.BaseContext = func() context.Context { return ctx }
	s := &session{relay: relay, client: c, cancel: cancel, out: make(chan outgoing, outgoingQueue)}
	p.sessions[id] = s
	p.wg.Add(2)
	go p.read(ctx, s)
	go p.write(ctx, s)
	return s, nil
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
			_ = s.client.Send(o.dest, o.packet)
		}
	}
}

// A relay that cannot be reached is tried again after retryFirst, then less and less often up to retryLast: each try costs
// a phone its radio and a relay that comes back a handshake with everybody. A change of network starts afresh (Reconnect).
const (
	retryFirst = 500 * time.Millisecond
	retryLast  = 10 * time.Second
)

func (p *Pool) read(ctx context.Context, s *session) {
	defer p.wg.Done()
	wait := retryFirst
	for ctx.Err() == nil {
		message, err := s.client.Recv()
		if err != nil {
			p.mu.Lock()
			s.ready = false
			p.mu.Unlock()
			select {
			case <-ctx.Done():
				return
			// Up to a quarter less, so that not every device comes back at once.
			case <-time.After(wait - rand.N(wait/4)):
				wait = min(2*wait, retryLast)
				continue
			}
		}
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
		s.cancel()
		go s.client.Close() // it may wait for a write to the dead connection
		delete(p.sessions, id)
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
