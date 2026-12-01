package transport

import (
	"sync"
	"time"

	"golang.zx2c4.com/wireguard/conn"
)

// Learned UDP paths (ADR 0044).
//
// A node that cannot declare an address (the Android app: the system refuses it the interface list, and it does no
// STUN) still has to be reachable by a peer that is publicly reachable. The rule that only a declared path may carry a
// peer's packets stays; the Mux may add exactly one exception, for one UDP address per peer, under these conditions:
//
//   - the address is the source of a packet WireGuard authenticated for that peer's key. Two events count and nothing
//     else does: a handshake response wireguard-go wrote after verifying the peer's initiation (its MAC1 names the
//     peer; the address is then tentative), and the state sampler seeing a new handshake or receive counter for a peer
//     whose endpoint wireguard-go moved to that address (ConfirmAuthenticated; the address is then confirmed);
//   - the peer is in the netmap (the Mux holds no other), is not a profile device, and no declared UDP path of it has
//     carried an authenticated packet for declaredQuiet;
//   - one address per peer and one peer per address; nothing is kept per source;
//   - a declared path is always tried first and is never replaced; a learned address never appears among the
//     declared ones;
//   - learning, replacing and expiring are logged, and an address nobody renews expires (learnedTentativeTTL,
//     learnedConfirmedTTL), checked on every use.
//
// Packets from an address nobody owns reach WireGuard only if they are a handshake initiation or a transport-data
// packet, only while some peer could be learned, and only within a global budget; everything else is dropped as it
// always was. Reaching WireGuard is not a path: only the two events above are.
const (
	learnedTentativeTTL = 15 * time.Second // an address a handshake answer went to, until traffic confirms it
	learnedConfirmedTTL = 2 * time.Minute  // an address authenticated traffic came from, since the last such packet
	declaredQuiet       = 30 * time.Second // a declared UDP path that carried nothing authenticated this long does not "work"

	unknownRate  = 200 // packets a second from unknown addresses that may reach WireGuard, for all sources together
	unknownBurst = 400
)

const msgData = 4

// isTransportData reports whether a packet has the shape of a WireGuard transport message: the type tag, and room for the
// header and the authentication tag. It says nothing of whether it is one.
func isTransportData(b []byte) bool {
	return len(b) >= 32 && b[0] == msgData && b[1] == 0 && b[2] == 0 && b[3] == 0
}

// budget is a token bucket shared by every unknown source.
type budget struct {
	mu     sync.Mutex
	tokens float64
	last   time.Time
}

func (b *budget) take(now time.Time) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.last.IsZero() {
		b.tokens = unknownBurst
	} else if d := now.Sub(b.last); d > 0 {
		b.tokens += d.Seconds() * unknownRate
		if b.tokens > unknownBurst {
			b.tokens = unknownBurst
		}
	}
	b.last = now
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

func (m *Mux) clockNow() time.Time {
	if m.now != nil {
		return m.now()
	}
	return time.Now()
}

// declaredUDPWorksLocked: the peer has a declared UDP path that carried an authenticated packet lately. Callers hold ps.mu.
func declaredUDPWorksLocked(ps *peerState, now time.Time) bool {
	if ps.lastDeclaredAuth.IsZero() || now.Sub(ps.lastDeclaredAuth) > declaredQuiet {
		return false
	}
	for _, p := range ps.paths {
		if p.tr == UDP {
			return true
		}
	}
	return false
}

// learnableLocked: a UDP address may be learned for this peer now. Callers hold ps.mu.
func learnableLocked(ps *peerState, now time.Time) bool {
	return !ps.profile && !declaredUDPWorksLocked(ps, now)
}

// anyLearnable reports whether some peer could be given a learned address.
func (m *Mux) anyLearnable(now time.Time) bool {
	m.peers.mu.RLock()
	defer m.peers.mu.RUnlock()
	for _, ps := range m.peers.byKey {
		ps.mu.Lock()
		ok := learnableLocked(ps, now)
		ps.mu.Unlock()
		if ok {
			return true
		}
	}
	return false
}

// admitUnknown decides whether a packet from an address no peer owns may reach WireGuard, which authenticates or drops
// it. It is not a path.
func (m *Mux) admitUnknown(pkt []byte) bool {
	if !isInitiation(pkt) && !isTransportData(pkt) {
		return false
	}
	now := m.clockNow()
	if !m.anyLearnable(now) {
		return false
	}
	return m.unknown.take(now)
}

// expireLearnedLocked forgets a learned address whose time is up. Callers hold ps.mu.
func (m *Mux) expireLearnedLocked(ps *peerState, now time.Time) {
	if ps.learnedAddr == "" || now.Before(ps.learnedUntil) {
		return
	}
	m.cfg.logf("[transport] learned udp path for peer %.8s at %s expired: no authenticated packet from it", ps.key, ps.learnedAddr)
	ps.learnedAddr, ps.learnedEP, ps.learnedConfirmed = "", nil, false
}

// learnedLocked returns the peer's learned UDP address if it is still good. Callers hold ps.mu.
func (m *Mux) learnedLocked(ps *peerState, now time.Time) (string, conn.Endpoint) {
	m.expireLearnedLocked(ps, now)
	return ps.learnedAddr, ps.learnedEP
}

func (ps *peerState) declaresUDPLocked(addr string) bool {
	for _, p := range ps.paths {
		if p.tr == UDP && p.ep.DstToString() == addr {
			return true
		}
	}
	return false
}

// learn gives a peer a learned UDP address, or renews it. confirmed says the address is the source of an authenticated
// packet; otherwise it is the destination of a handshake response WireGuard wrote, and lives learnedTentativeTTL. It reports
// whether the peer may use the address afterwards.
func (m *Mux) learn(ps *peerState, addr string, inner conn.Endpoint, confirmed bool) bool {
	now := m.clockNow()

	// One peer per address: the address leaves any other peer that holds it. The table is read first (its lock comes
	// before a peer's everywhere else).
	m.peers.mu.RLock()
	for _, other := range m.peers.byKey {
		if other == ps {
			continue
		}
		other.mu.Lock()
		if other.learnedAddr == addr {
			m.cfg.logf("[transport] learned udp path %s moved from peer %.8s to peer %.8s", addr, other.key, ps.key)
			other.learnedAddr, other.learnedEP, other.learnedConfirmed = "", nil, false
		}
		other.mu.Unlock()
	}
	m.peers.mu.RUnlock()

	ps.mu.Lock()
	defer ps.mu.Unlock()
	m.expireLearnedLocked(ps, now)
	if !learnableLocked(ps, now) || ps.declaresUDPLocked(addr) {
		return false
	}
	ttl := learnedTentativeTTL
	if confirmed {
		ttl = learnedConfirmedTTL
	}
	switch {
	case ps.learnedAddr == addr:
		// The same address: renewed, never downgraded, and only an authenticated packet makes it confirmed.
		if confirmed {
			ps.learnedConfirmed, ps.learnedUntil = true, now.Add(ttl)
		} else if !ps.learnedConfirmed {
			ps.learnedUntil = now.Add(ttl)
		}
		return true
	case ps.learnedAddr != "":
		m.cfg.logf("[transport] learned udp path for peer %.8s moved from %s to %s (%s)", ps.key, ps.learnedAddr, addr, how(confirmed))
	default:
		m.cfg.logf("[transport] learned udp path for peer %.8s at %s (%s)", ps.key, addr, how(confirmed))
	}
	ps.learnedAddr, ps.learnedEP, ps.learnedConfirmed, ps.learnedUntil = addr, inner, confirmed, now.Add(ttl)
	return true
}

func how(confirmed bool) string {
	if confirmed {
		return "authenticated packet"
	}
	return "authenticated handshake, tentative"
}

// learnFromSampler is ConfirmAuthenticated for an address no declared path of the peer has: the sampler saw WireGuard
// move the peer's endpoint there after authenticating a packet.
func (m *Mux) learnFromSampler(ps *peerState, addr string) bool {
	inner, err := parseUDPEndpoint(addr)
	if err != nil {
		return false
	}
	return m.learn(ps, addr, inner, true)
}

func parseUDPEndpoint(addr string) (conn.Endpoint, error) {
	if spec, ok := lookup(UDP); ok {
		return spec.ParseEndpoint(addr)
	}
	return conn.NewStdNetBind().ParseEndpoint(addr)
}

// bindLearned binds addr to the eligible peer every packet in bufs is a handshake response for, and returns it; nil when
// any packet is not a handshake response whose MAC1 names one and the same peer that may be learned. Only a response
// wireguard-go wrote, after authenticating the peer's initiation, can reach here for such a peer.
func (m *Mux) bindLearned(bufs [][]byte, inner conn.Endpoint) *peerState {
	if len(bufs) == 0 {
		return nil
	}
	now := m.clockNow()
	var target *peerState
	m.peers.mu.RLock()
	for _, b := range bufs {
		if len(b) != sizeResponse || b[0] != msgResponse || b[1]|b[2]|b[3] != 0 {
			m.peers.mu.RUnlock()
			return nil
		}
		var found *peerState
		for _, ps := range m.peers.byKey {
			ps.mu.Lock()
			ok := learnableLocked(ps, now)
			ps.mu.Unlock()
			if ok && macMatches(b, responseMAC1Offset, ps.mac1) {
				found = ps
				break
			}
		}
		if found == nil || (target != nil && found != target) {
			m.peers.mu.RUnlock()
			return nil
		}
		target = found
	}
	m.peers.mu.RUnlock()
	if target == nil || !m.learn(target, inner.DstToString(), inner, false) {
		return nil
	}
	return target
}

// LearnedPath is the peer's learned UDP address as "udp://host:port", or "" when it has none. For diagnostics and tests.
func (m *Mux) LearnedPath(key string) string {
	k, _, err := normaliseKey(key)
	if err != nil {
		return ""
	}
	ps := m.peerByKey(k)
	if ps == nil {
		return ""
	}
	ps.mu.Lock()
	defer ps.mu.Unlock()
	addr, _ := m.learnedLocked(ps, m.clockNow())
	if addr == "" {
		return ""
	}
	return UDP + "://" + addr
}

// learnedAllowsLocked: addr is the peer's learned UDP address, and it is still good. Callers hold ps.mu.
func (m *Mux) learnedAllowsLocked(ps *peerState, tr, addr string) bool {
	if tr != UDP || addr == "" {
		return false
	}
	now := m.clockNow()
	have, _ := m.learnedLocked(ps, now)
	// A declared path that works wins: the learned address carries nothing meanwhile, and is not renewed.
	return have == addr && !declaredUDPWorksLocked(ps, now)
}
