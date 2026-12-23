package transport

import (
	"context"
	"encoding/binary"
	"maps"
	"net"
	"net/netip"
	"net/url"
	"slices"
	"sort"
	"sync"
	"time"

	"golang.zx2c4.com/wireguard/conn"

	"github.com/sovereign/proxy/v4/pkg/nat"
)

// The address a node has on the outside.
//
// Behind a router the node's packets leave from an address and port the router chose, and that is where a peer has to
// send. Only a packet from the socket WireGuard uses shows which port it got, so the question goes out through the Mux and
// the answer is taken out of the received packets before WireGuard sees them. The relays answer, on UDP, at the port of
// their HTTPS address.
//
// An answer counts only if it repeats the 96 random bits of a question that is still open and comes from the address that
// was asked. A relay can lie about it; the peers would then send to a place that cannot answer their handshakes, and use
// the relay as before.
const (
	stunPadding    = 24 // makes a question longer than any answer (internal/derpwire/stun.go)
	stunOpenFor    = 5 * time.Second
	stunValidFor   = 3 * time.Minute
	stunMostAsked  = 4
	stunResolveFor = 3 * time.Second
)

type stunQuestion struct {
	server netip.AddrPort
	at     time.Time
}

type stunAnswer struct {
	addr netip.AddrPort
	at   time.Time
	// moves is how many answers in a row gave another port of the same address.
	moves int
}

type reflexive struct {
	mu      sync.Mutex
	open    map[[12]byte]stunQuestion
	answers map[netip.AddrPort]stunAnswer // by the server that gave it
	told    map[netip.Addr]uint16         // the port Addresses gave last for each address
}

// AskAddress asks the relays, and extra servers given as host:port, which address this node's packets come from. It
// waits for their names, up to stunResolveFor, and not for the answers: Addresses has those as they arrive. It does nothing
// while UDP is not allowed.
func (m *Mux) AskAddress(ctx context.Context, extra ...string) {
	m.openMu.RLock()
	udpOpen := m.open[UDP] != nil
	servers := append([]string(nil), extra...)
	for _, r := range m.cfg.Relays {
		if u, err := url.Parse(r.URL); err == nil && u.Hostname() != "" {
			port := u.Port()
			if port == "" {
				port = "443"
			}
			servers = append(servers, net.JoinHostPort(u.Hostname(), port))
		}
	}
	m.openMu.RUnlock()
	if !udpOpen || !m.Allows(UDP) {
		return
	}
	var asking sync.WaitGroup
	for _, server := range servers[:min(len(servers), stunMostAsked)] {
		asking.Go(func() {
			for _, to := range resolveServer(ctx, server) {
				m.askServer(to)
			}
		})
	}
	asking.Wait()
}

// resolveServer returns a server's first address of each family.
func resolveServer(ctx context.Context, server string) []netip.AddrPort {
	host, service, err := net.SplitHostPort(server)
	if err != nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, stunResolveFor)
	defer cancel()
	port, err := net.DefaultResolver.LookupPort(ctx, "udp", service)
	if err != nil {
		return nil
	}
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil {
		return nil
	}
	var out []netip.AddrPort
	var have4, have6 bool
	for _, ip := range ips {
		ip = ip.Unmap()
		if (ip.Is4() && have4) || (ip.Is6() && have6) {
			continue
		}
		have4, have6 = have4 || ip.Is4(), have6 || ip.Is6()
		out = append(out, netip.AddrPortFrom(ip, uint16(port)))
	}
	return out
}

func (m *Mux) askServer(to netip.AddrPort) {
	q, err := nat.NewSTUNBindingRequest()
	if err != nil {
		return
	}
	q.Attributes[nat.AttrPadding] = make([]byte, stunPadding)
	ep, err := parseUDPEndpoint(to.String())
	if err != nil {
		return
	}
	now := m.clockNow()
	r := &m.reflexive
	r.mu.Lock()
	if r.open == nil {
		r.open, r.answers = map[[12]byte]stunQuestion{}, map[netip.AddrPort]stunAnswer{}
	}
	for id, asked := range r.open {
		if now.Sub(asked.at) > stunOpenFor {
			delete(r.open, id)
		}
	}
	r.open[q.TransactionID] = stunQuestion{to, now}
	r.mu.Unlock()
	_ = m.sendOne(UDP, ep, [][]byte{q.Encode()})
}

// isSTUNAnswer tells a STUN answer from every WireGuard message by its first bytes: 1, 1 and the magic number, where a
// WireGuard message has its type and three bytes that are never those.
func isSTUNAnswer(b []byte) bool {
	return len(b) >= nat.STUNHeaderSize && binary.BigEndian.Uint16(b) == nat.STUNBindingResponse &&
		binary.BigEndian.Uint32(b[4:]) == nat.STUNMagicCookie
}

// takeSTUNAnswer reads an answer. The packet is not WireGuard's whether or not anything was asked.
func (m *Mux) takeSTUNAnswer(b []byte, from conn.Endpoint) {
	var id [12]byte
	copy(id[:], b[8:20])
	r := &m.reflexive
	r.mu.Lock()
	defer r.mu.Unlock()
	asked, ok := r.open[id]
	now := m.clockNow()
	if !ok || from.DstIP().Unmap() != asked.server.Addr() || now.Sub(asked.at) > stunOpenFor {
		return
	}
	answer, err := nat.DecodeSTUN(b)
	if err != nil {
		return
	}
	mapped, err := answer.GetXORMappedAddress()
	if err != nil {
		return
	}
	addr := mapped.AddrPort()
	addr = netip.AddrPortFrom(addr.Addr().Unmap(), addr.Port())
	if !addr.IsValid() || addr.Port() == 0 || addr.Addr().IsUnspecified() {
		return
	}
	delete(r.open, id)
	latest := stunAnswer{addr: addr, at: now}
	if before, ok := r.answers[asked.server]; ok && before.addr.Addr() == addr.Addr() && before.addr != addr {
		latest.moves = before.moves + 1
	}
	r.answers[asked.server] = latest
}

// Addresses are the outside addresses the servers saw lately, in a stable order, each with one port.
//
// A router that uses another port for every destination shows each server another one, and new ones once it has forgotten
// the old. No peer can use them, but a peer's own router may let this node's packets in once the peer has sent something
// to the address, whatever the port. So the port given first stays: every change is a new network map for the whole fleet.
func (m *Mux) Addresses() []netip.AddrPort {
	now := m.clockNow()
	r := &m.reflexive
	r.mu.Lock()
	defer r.mu.Unlock()
	ports := map[netip.Addr]map[uint16]bool{}
	restless := map[netip.Addr]bool{}
	for server, a := range r.answers {
		if now.Sub(a.at) > stunValidFor {
			delete(r.answers, server)
			continue
		}
		ip := a.addr.Addr()
		if ports[ip] == nil {
			ports[ip] = map[uint16]bool{}
		}
		ports[ip][a.addr.Port()] = true
		// One move is a router that was restarted.
		restless[ip] = restless[ip] || a.moves > 1
	}
	told := map[netip.Addr]uint16{}
	var out []netip.AddrPort
	for ip, seen := range ports {
		port, known := r.told[ip]
		if !known || (len(seen) == 1 && !restless[ip]) {
			port = slices.Min(slices.Collect(maps.Keys(seen)))
		}
		told[ip] = port
		out = append(out, netip.AddrPortFrom(ip, port))
	}
	r.told = told
	sort.Slice(out, func(i, j int) bool { return out[i].Compare(out[j]) < 0 })
	return out
}

// NetworkChanged drops what was true of the network the node has left: the relay connections, which would otherwise be
// found dead only after a timeout, the outside addresses, and the evidence for every peer's path, so that the next packet
// to each peer tries all of them.
func (m *Mux) NetworkChanged() {
	r := &m.reflexive
	r.mu.Lock()
	clear(r.open)
	clear(r.answers)
	clear(r.told)
	r.mu.Unlock()

	m.peers.mu.RLock()
	all := make([]*peerState, 0, len(m.peers.byKey))
	for _, ps := range m.peers.byKey {
		all = append(all, ps)
	}
	m.peers.mu.RUnlock()
	for _, ps := range all {
		ps.mu.Lock()
		ps.lastAuthenticated = time.Time{}
		ps.lastDeclaredAuth = time.Time{}
		ps.climb = climb{}
		ps.fails = 0
		ps.winner = ""
		ps.dataRacing = false
		ps.mu.Unlock()
	}

	m.openMu.RLock()
	var targets []Reconnecter
	for _, t := range m.open {
		if r, ok := t.(Reconnecter); ok {
			targets = append(targets, r)
		}
	}
	m.openMu.RUnlock()
	for _, t := range targets {
		t.Reconnect()
	}
}
