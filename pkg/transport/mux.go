package transport

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.zx2c4.com/wireguard/conn"
)

// DefaultStagger is how long the Mux waits before racing a handshake initiation over the
// next transport. It is RFC 8305's connection attempt delay: long enough that a direct
// path that works answers first, short enough that a blocked one costs a quarter of a
// second and not a retransmission.
const DefaultStagger = 250 * time.Millisecond

// nameSet is an immutable set of transport names.
type nameSet map[string]struct{}

func newNameSet(names []string) nameSet {
	s := make(nameSet, len(names))
	for _, n := range names {
		s[n] = struct{}{}
	}
	return s
}

func (s nameSet) has(name string) bool {
	_, ok := s[name]
	return ok
}

func (s nameSet) equal(o nameSet) bool {
	if len(s) != len(o) {
		return false
	}
	for n := range s {
		if !o.has(n) {
			return false
		}
	}
	return true
}

func (s nameSet) list() []string {
	out := make([]string, 0, len(s))
	for n := range s {
		out = append(out, n)
	}
	return Canonical(out)
}

type counters struct {
	txPackets, txBytes, rxPackets, rxBytes atomic.Uint64
}

// Stats are the packets and bytes a transport has moved since the Mux was built. They
// are counted at the Mux, above the transport, so they cover exactly what wireguard-go
// sent and received, and a transport that is not allowed shows zero.
type Stats struct {
	TxPackets, TxBytes, RxPackets, RxBytes uint64
}

// Mux is a conn.Bind that carries one WireGuard device over several transports at once.
//
// It listens on every allowed transport, accepts WireGuard packets from any of them, and
// sends each packet through the transport its endpoint names. Handshake initiations are
// raced over all of a peer's paths in preference order (see sendInitiation); everything
// else follows wireguard-go's roaming, which moves a peer to the place its last
// authenticated packet came from.
//
// A transport that is not in the allowed set is never opened and never used, and
// withdrawing it takes effect at once: SetAllowed closes it before returning, and Send
// refuses it even if a stale endpoint still names it. There is no fallback to a
// transport the policy does not allow.
type Mux struct {
	cfg     Config
	stagger time.Duration
	clock   clock
	now     func() time.Time // the time of learned paths (learned.go); tests replace it

	unknown budget // packets from unknown addresses that may reach WireGuard

	allowed  atomic.Pointer[nameSet]
	relayIDs atomic.Pointer[nameSet]

	openMu sync.RWMutex
	open   map[string]Transport
	isOpen bool

	peers *peerTable

	reflexive reflexive // reflexive.go

	stats [5]counters // indexed by Rank

	received chan struct{} // Received
	udpPort  atomic.Uint32 // UDPPort

	dropNotedAt atomic.Int64 // UnixNano of the last note about dropped packets (noteDropped)
	dropCount   atomic.Int64 // packets dropped since that note
}

var _ conn.Bind = (*Mux)(nil)

// Option adjusts a Mux.
type Option func(*Mux)

// WithStagger sets the delay between transports when racing a handshake initiation.
func WithStagger(d time.Duration) Option {
	return func(m *Mux) {
		if d > 0 {
			m.stagger = d
		}
	}
}

// NewMux builds a closed Mux that will open the given transports. A name that is not a
// transport this build knows is dropped, so an unknown name allows nothing.
func NewMux(cfg Config, allowed []string, opts ...Option) *Mux {
	m := &Mux{
		cfg:     cfg,
		stagger: DefaultStagger,
		clock:   realClock{},
		now:     time.Now,
		open:    map[string]Transport{},
		peers:   newPeerTable(),

		received: make(chan struct{}, 1),
	}
	set := newNameSet(Canonical(allowed))
	m.allowed.Store(&set)
	ids := nameSet{}
	for _, r := range cfg.Relays {
		ids[r.Region] = struct{}{}
	}
	m.relayIDs.Store(&ids)
	for _, o := range opts {
		o(m)
	}
	return m
}

// Allowed lists the transports currently allowed, in preference order.
func (m *Mux) Allowed() []string { return m.allowed.Load().list() }

// Allows reports whether a transport is currently allowed.
func (m *Mux) Allows(name string) bool { return m.allowed.Load().has(name) }

// SetAllowed replaces the allowed set and reports whether it changed.
//
// A transport that is no longer allowed is closed before this returns, so nothing more
// is sent or accepted over it. A transport newly allowed is not opened here: the caller
// reopens the bind (wireguard-go: a listen_port update), which calls Open again.
func (m *Mux) SetAllowed(names []string) (changed bool) {
	next := newNameSet(Canonical(names))
	prev := m.allowed.Swap(&next)
	if prev != nil && prev.equal(next) {
		return false
	}

	m.openMu.Lock()
	var withdrawn []Transport
	for name, t := range m.open {
		if !next.has(name) {
			withdrawn = append(withdrawn, t)
			delete(m.open, name)
		}
	}
	m.openMu.Unlock()

	for _, t := range withdrawn {
		_ = t.Close()
	}
	return true
}

// Reconfigure passes new settings (the relay list) to every open transport that takes
// them, and keeps them for the transports opened later.
func (m *Mux) Reconfigure(update func(*Config)) {
	m.openMu.Lock()
	update(&m.cfg)
	ids := nameSet{}
	for _, r := range m.cfg.Relays {
		ids[r.Region] = struct{}{}
	}
	m.relayIDs.Store(&ids)
	cfg := m.cfg
	var targets []Reconfigurer
	for _, t := range m.open {
		if r, ok := t.(Reconfigurer); ok {
			targets = append(targets, r)
		}
	}
	m.openMu.Unlock()

	for _, r := range targets {
		r.Reconfigure(cfg)
	}
}

// Open starts every allowed transport. The port is the UDP port; the one reported back
// is the UDP transport's, or zero when UDP is not allowed.
//
// A transport that fails to open is logged and left out, so a transport whose port is
// taken does not take the others down; if nothing at all opens, the first error is
// returned.
func (m *Mux) Open(port uint16) ([]conn.ReceiveFunc, uint16, error) {
	m.openMu.Lock()
	defer m.openMu.Unlock()

	if m.isOpen {
		return nil, 0, conn.ErrBindAlreadyOpen
	}

	allowed := m.allowed.Load()
	var (
		fns      []conn.ReceiveFunc
		actual   uint16
		firstErr error
		opened   = map[string]Transport{}
	)

	for _, name := range Order {
		if !allowed.has(name) {
			continue
		}
		spec, ok := lookup(name)
		if !ok {
			// Allowed by policy but not linked into this binary. The node reports what it
			// was built with, so the control plane does not offer it; if it does anyway,
			// this is the node saying no.
			m.cfg.logf("[transport] %s is allowed but not built into this binary", name)
			continue
		}

		t, err := spec.New(m.cfg)
		if err != nil {
			firstErr = firstError(firstErr, fmt.Errorf("transport %s: %w", name, err))
			m.cfg.logf("[transport] %s could not be created: %v", name, err)
			continue
		}
		tfns, p, err := t.Open(port)
		if err != nil {
			_ = t.Close()
			firstErr = firstError(firstErr, fmt.Errorf("transport %s: %w", name, err))
			m.cfg.logf("[transport] %s could not be opened: %v", name, err)
			continue
		}

		for _, fn := range tfns {
			fns = append(fns, m.wrapReceive(name, fn))
		}
		if name == UDP {
			actual = p
			m.udpPort.Store(uint32(p))
		}
		opened[name] = t
	}

	if len(opened) == 0 && firstErr != nil {
		return nil, 0, firstErr
	}

	m.open = opened
	m.isOpen = true
	return fns, actual, nil
}

func firstError(prev, next error) error {
	if prev != nil {
		return prev
	}
	return next
}

// Close closes every open transport and cancels everything scheduled. The peers' paths
// are kept, so a reopened Mux resumes with the same peers.
func (m *Mux) Close() error {
	m.openMu.Lock()
	open := m.open
	m.open = map[string]Transport{}
	m.isOpen = false
	m.openMu.Unlock()

	m.peers.mu.RLock()
	all := make([]*peerState, 0, len(m.peers.byKey))
	for _, ps := range m.peers.byKey {
		all = append(all, ps)
	}
	m.peers.mu.RUnlock()
	for _, ps := range all {
		m.dropAttempt(ps)
	}

	var err error
	for _, t := range open {
		err = errors.Join(err, t.Close())
	}
	return err
}

// SetMark sets the packet mark on every open transport that supports one.
func (m *Mux) SetMark(mark uint32) error {
	m.openMu.RLock()
	defer m.openMu.RUnlock()

	var err error
	for _, t := range m.open {
		err = errors.Join(err, t.SetMark(mark))
	}
	return err
}

// BatchSize is the largest batch of any built transport, in every state, so that
// wireguard-go sizes its buffers once.
func (m *Mux) BatchSize() int { return maxBatch() }

// ParseEndpoint parses "<transport>://<address>", a bare "host:port" (which is UDP), a
// "peer://<key>" declared with SetPeerPaths, or "none://". A transport that is not
// allowed is refused rather than parsed: an endpoint on it could only ever be used to
// send.
func (m *Mux) ParseEndpoint(s string) (conn.Endpoint, error) {
	scheme, addr, found := strings.Cut(s, "://")
	if !found {
		scheme, addr = UDP, s
	}
	scheme = strings.ToLower(scheme)

	switch scheme {
	case "none":
		return &endpoint{tr: trNone}, nil
	case "peer":
		k, _, err := normaliseKey(addr)
		if err != nil {
			return nil, err
		}
		ps := m.peerByKey(k)
		if ps == nil {
			return nil, fmt.Errorf("transport: no paths were declared for peer %.8s", k)
		}
		return newPeerLevel(ps), nil
	}

	if !m.allowed.Load().has(scheme) {
		return nil, fmt.Errorf("%w: %q", ErrNotAllowed, scheme)
	}
	spec, ok := lookup(scheme)
	if !ok {
		return nil, fmt.Errorf("%w: %q", ErrNotBuilt, scheme)
	}
	inner, err := spec.ParseEndpoint(addr)
	if err != nil {
		return nil, err
	}
	return newConcrete(scheme, inner), nil
}

// Send sends WireGuard packets to an endpoint.
//
// A handshake initiation is raced over the peer's paths. Everything else goes through
// the one transport the endpoint names.
func (m *Mux) Send(bufs [][]byte, e conn.Endpoint) error {
	ep, ok := e.(*endpoint)
	if !ok {
		return conn.ErrWrongEndpointType
	}
	if ep.moved.Load() != nil {
		m.follow(ep)
	}

	var rest [][]byte
	var err error
	for i, b := range bufs {
		if !isInitiation(b) {
			if rest != nil {
				rest = append(rest, b)
			}
			continue
		}
		if rest == nil {
			rest = append(make([][]byte, 0, len(bufs)), bufs[:i]...)
		}
		err = errors.Join(err, m.sendInitiation(ep, b))
	}
	if rest == nil {
		// No initiation among them: the common case, with no copying.
		return m.sendConcrete(ep, bufs)
	}
	if len(rest) > 0 {
		err = errors.Join(err, m.sendConcrete(ep, rest))
	}
	return err
}

// sendConcrete sends through the transport an endpoint names; a peer-level endpoint
// resolves to the peer's first usable path.
func (m *Mux) sendConcrete(ep *endpoint, bufs [][]byte) error {
	switch {
	case ep.tr == trNone:
		return ErrNoPath
	case ep.inner != nil:
		ps := ep.peer.Load()
		if ps == nil {
			ps = m.incomingPeer(ep.tr, ep.inner.DstToString())
		}
		if ps == nil && ep.tr == UDP {
			if ps = m.bindProfile(bufs, ep.inner); ps == nil {
				ps = m.bindLearned(bufs, ep.inner)
			}
			if ps != nil {
				ep.peer.Store(ps)
			}
		}
		if ps == nil {
			return ErrNoPath
		}
		ps.mu.Lock()
		now := m.clockNow()
		race := time.Since(ps.lastAuthenticated) > freshPath
		ps.climb.heard(ep)
		if ps.profile {
			for _, b := range bufs {
				if isResponse(b) && handshakeIsFor(b, ps.mac1) {
					ps.gaveIndexLocked(senderIndex(b))
				}
			}
		}
		ps.mu.Unlock()
		var err error
		if race {
			// The race sends on the first path now and on the others after a stagger,
			// or only on this endpoint's path while another race for the peer runs.
			err = m.raceData(ps, ep, bufs)
		} else {
			for _, c := range m.betterPaths(ps, ep, bufs, now) {
				_ = m.sendCandidate(ps, c, bufs)
			}
			err = m.sendCandidate(ps, candidate{tr: ep.tr, ep: ep.inner}, bufs)
		}
		if err == nil || errors.Is(err, ErrNotAllowed) {
			return err
		}
		// The write failed here and now (EPERM from a firewall, an unreachable
		// network): the other paths are tried at once rather than losing the batch or
		// leaving it to a stagger timer. A duplicate that a timer still sends is
		// dropped by WireGuard's replay window.
		if ferr := m.sendFirstWorking(ps, m.candidates(ps, nil), bufs, ep.tr, ep.inner); ferr != nil {
			return errors.Join(err, ferr)
		}
		return nil
	}

	ps := ep.peer.Load()
	if ps == nil {
		return ErrNoPath
	}
	cands := m.candidates(ps, nil)
	if len(cands) == 0 {
		return ErrNoPath
	}
	// The transport that last carried authenticated traffic goes first while that
	// evidence is fresh; the rest follow in preference order.
	ps.mu.Lock()
	winner, fresh := ps.winner, time.Since(ps.lastAuthenticated) <= 2*time.Second
	ps.mu.Unlock()
	if fresh && winner != "" {
		sort.SliceStable(cands, func(i, j int) bool { return cands[i].tr == winner && cands[j].tr != winner })
	}
	return m.sendFirstWorking(ps, cands, bufs, "", nil)
}

// sendFirstWorking sends through the first candidate whose write succeeds, skipping
// the one already tried (skipTr/skipEP). A local failure on one path (EPERM, no route)
// says nothing about the others, so a peer-level endpoint never stays on a path that
// cannot send while an allowed one can. With every path failing, the errors are
// returned together.
func (m *Mux) sendFirstWorking(ps *peerState, cands []candidate, bufs [][]byte, skipTr string, skipEP conn.Endpoint) error {
	var errs error
	tried := false
	for _, c := range cands {
		if skipEP != nil && c.same(skipTr, skipEP) {
			continue
		}
		tried = true
		err := m.sendCandidate(ps, c, bufs)
		if err == nil {
			return nil
		}
		errs = errors.Join(errs, fmt.Errorf("%s: %w", c.tr, err))
	}
	if !tried {
		return ErrNoPath
	}
	return errs
}

// sendOne is the only place a packet leaves the Mux, and so the only place the policy has
// to be enforced on the way out.
func (m *Mux) sendOne(tr string, inner conn.Endpoint, bufs [][]byte) error {
	if !m.allowed.Load().has(tr) {
		return fmt.Errorf("%w: %q", ErrNotAllowed, tr)
	}

	m.openMu.RLock()
	t := m.open[tr]
	m.openMu.RUnlock()
	if t == nil {
		return net.ErrClosed
	}

	err := t.Send(bufs, inner)
	if err == nil {
		c := &m.stats[Rank(tr)]
		var total uint64
		for _, b := range bufs {
			total += uint64(len(b))
		}
		c.txPackets.Add(uint64(len(bufs)))
		c.txBytes.Add(total)
	}
	return err
}

// wrapReceive tags encrypted packets; only WireGuard may authenticate a path.
func (m *Mux) wrapReceive(name string, fn conn.ReceiveFunc) conn.ReceiveFunc {
	c := &m.stats[Rank(name)]
	var known sources // wireguard-go calls each receive function from one goroutine

	return func(packets [][]byte, sizes []int, eps []conn.Endpoint) (int, error) {
		n, err := fn(packets, sizes, eps)
		if err != nil {
			if isPeerGone(err) {
				// Windows reports an ICMP "port unreachable" (an earlier send to a peer whose socket
				// had just closed) as an error of the next read on this socket. It says nothing of
				// the socket: wireguard-go ends a receive loop on any error it does not know, and
				// a node that stopped receiving here stays deaf until it restarts.
				return 0, nil
			}
			return n, err
		}

		if !m.allowed.Load().has(name) {
			// Withdrawn between the packet arriving and this call: it is not delivered.
			for i := 0; i < n; i++ {
				sizes[i] = 0
			}
			return n, nil
		}

		if n > 0 && len(m.received) == 0 {
			select {
			case m.received <- struct{}{}:
			default:
			}
		}
		arrived := m.clockNow()
		// The packets of a read mostly come from one place. Whose place that is, is asked once per read.
		var from netip.AddrPort
		var last *endpoint
		for i := 0; i < n; i++ {
			if sizes[i] == 0 {
				continue
			}
			if name == UDP && isSTUNAnswer(packets[i][:sizes[i]]) {
				m.takeSTUNAnswer(packets[i][:sizes[i]], eps[i])
				sizes[i] = 0
				continue
			}
			at := addrPortOf(eps[i])
			if last != nil && at.IsValid() && at == from && !isResponse(packets[i][:sizes[i]]) {
				c.rxPackets.Add(1)
				c.rxBytes.Add(uint64(sizes[i]))
				eps[i] = last
				continue
			}
			ps := known.peer(m, name, at, eps[i])
			if ps == nil {
				// On a gateway, a handshake initiation from an address no peer declared may
				// be a profile device that has just joined or changed network (ADR 0029).
				// wireguard-go authenticates it; the answer may only go back if its MAC1
				// names a profile device (bindProfile). Anything else stays dropped.
				if name == UDP && isInitiation(packets[i][:sizes[i]]) && m.hasProfilePeer() {
					c.rxPackets.Add(1)
					c.rxBytes.Add(uint64(sizes[i]))
					eps[i] = newConcrete(name, eps[i])
					continue
				}
				// The same device with the session it has: data, whose index names it (roam.go).
				if name == UDP {
					if moved := m.movedProfile(packets[i][:sizes[i]]); moved != nil {
						c.rxPackets.Add(1)
						c.rxBytes.Add(uint64(sizes[i]))
						ep := newConcrete(name, eps[i])
						ep.moved.Store(moved)
						eps[i] = ep
						continue
					}
				}
				// A node that cannot declare an address (ADR 0044) speaks first from wherever it is. WireGuard
				// authenticates what reaches it; only what it authenticated can become a path (learned.go).
				if name == UDP && m.admitUnknown(packets[i][:sizes[i]]) {
					c.rxPackets.Add(1)
					c.rxBytes.Add(uint64(sizes[i]))
					eps[i] = newConcrete(name, eps[i])
					continue
				}
				m.noteDropped(name, eps[i].DstToString())
				sizes[i] = 0
				continue
			}
			pkt := packets[i][:sizes[i]]
			c.rxPackets.Add(1)
			c.rxBytes.Add(uint64(len(pkt)))
			if isResponse(pkt) {
				ps.mu.Lock()
				ps.noteAnsweredLocked(pkt)
				ps.mu.Unlock()
			}

			ep := newConcrete(name, eps[i])
			ep.arrived = arrived
			ep.peer.Store(ps)
			eps[i] = ep
			from, last = at, ep
		}
		return n, nil
	}
}

// noteDropped says, at most once in 30 seconds in all, that packets came from an address no peer declared and
// were dropped unread: the last such source, and how many were dropped since the previous note. Dropping is the
// rule (only a declared path may carry a peer's packets), but it is silent otherwise, and a peer whose address
// the netmap does not carry yet is then indistinguishable from a peer that is down. One limit for every source,
// not one per source: on a public port anyone can send from any number of forged addresses, and a table keyed
// by source would grow without bound.
func (m *Mux) noteDropped(tr, addr string) {
	n := m.dropCount.Add(1)
	now := time.Now().UnixNano()
	last := m.dropNotedAt.Load()
	if last != 0 && now-last < int64(30*time.Second) {
		return
	}
	if !m.dropNotedAt.CompareAndSwap(last, now) {
		return
	}
	m.dropCount.Add(-n)
	m.cfg.logf("[transport] dropped %d packet(s) from addresses no peer declares, the last from %s://%s (declared: %s)",
		n, tr, addr, m.declaredUDP())
}

func (m *Mux) declaredUDP() string {
	m.peers.mu.RLock()
	defer m.peers.mu.RUnlock()
	var out []string
	for _, ps := range m.peers.byKey {
		ps.mu.Lock()
		for _, p := range ps.paths {
			if p.tr == UDP {
				out = append(out, fmt.Sprintf("%.8s=%s", ps.key, p.ep.DstToString()))
			}
		}
		ps.mu.Unlock()
	}
	sort.Strings(out)
	return strings.Join(out, " ")
}

// UDPPort is the port UDP was last opened on, which with Config.AnyPort may not be the one asked for; 0 before that.
func (m *Mux) UDPPort() uint16 { return uint16(m.udpPort.Load()) }

// Received holds a value when something arrived since the last read of it. It is for one reader.
func (m *Mux) Received() <-chan struct{} { return m.received }

func (m *Mux) RelayHomes() []string {
	m.openMu.RLock()
	t := m.open[DERP]
	m.openMu.RUnlock()
	if h, ok := t.(HomeReporter); ok {
		return h.Homes()
	}
	return nil
}

// Stats returns the per-transport counters, keyed by transport name. Transports that
// moved nothing are present with zeros.
func (m *Mux) Stats() map[string]Stats {
	out := make(map[string]Stats, len(Order))
	for i, name := range Order {
		c := &m.stats[i]
		out[name] = Stats{
			TxPackets: c.txPackets.Load(),
			TxBytes:   c.txBytes.Load(),
			RxPackets: c.rxPackets.Load(),
			RxBytes:   c.rxBytes.Load(),
		}
	}
	return out
}
