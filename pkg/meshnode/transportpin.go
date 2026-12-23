package meshnode

import (
	"fmt"
	"sync/atomic"
	"time"

	"github.com/sovereign/proxy/v4/pkg/dataplane"
	"github.com/sovereign/proxy/v4/pkg/transport"
)

// transportPin is a node's own choice of how its WireGuard travels, inside what the policy allows. It never
// widens the policy: it only removes paths. The app uses it to try UDP first and then the relay (WebSocket on
// 443), and to come back (ADR 0040).
//
// The pin works on the peers' declared paths, not on the set of open transports. Every transport the policy
// allows stays open, so a node pinned to UDP is still connected to its relays, still reports them as its
// homes, and a peer can find it there the moment the node moves to the relay; changing the pin is a change of
// peer set (no socket is closed, nothing is reopened).
//
//	""    every path the policy allows (the Mux races them)
//	udp   UDP paths only
//	derp  relay paths only (derp-v2: TLS on the relay's port, 443 in production)
type transportPin struct{ v atomic.Pointer[string] }

func validPin(name string) bool { return name == "" || name == transport.UDP || name == transport.DERP }

func (p *transportPin) get() string {
	if p == nil {
		return ""
	}
	if s := p.v.Load(); s != nil {
		return *s
	}
	return ""
}

func (p *transportPin) set(name string) error {
	if !validPin(name) {
		return fmt.Errorf("meshnode: %q is not a transport a node can be pinned to", name)
	}
	p.v.Store(&name)
	return nil
}

// filterPeers removes, from the paths of every peer, the paths of the transports the pin excludes.
func (p *transportPin) filterPeers(peers []dataplane.Peer) []dataplane.Peer {
	pin := p.get()
	if pin == "" {
		return peers
	}
	out := make([]dataplane.Peer, len(peers))
	for i, peer := range peers {
		out[i] = peer
		if len(peer.Paths) == 0 {
			continue
		}
		kept := make([]transport.PathSpec, 0, len(peer.Paths))
		for _, path := range peer.Paths {
			if path.Transport == pin {
				kept = append(kept, path)
			}
		}
		out[i].Paths = kept
	}
	return out
}

// PathObservation is what the data plane knows about one peer: when it last completed a WireGuard handshake and
// over which transport the last authenticated packet came ("udp", "derp", or "" when none has).
type PathObservation struct {
	// PublicKey is the peer's WireGuard public key as the data plane holds it (hex).
	PublicKey     string
	LastHandshake time.Time
	// ObservedAt is when authenticated traffic was last seen on the current endpoint; zero when none has been.
	ObservedAt time.Time
	// Transport is the transport of the peer's current endpoint once authenticated traffic has been seen there.
	Transport string
}

// SetTransport pins the node to one transport ("udp" or "derp"), or to none ("") so that every path the policy
// allows is used. It applies at once, to the running node, without closing anything.
func (h *Handle) SetTransport(name string) error {
	if err := h.pin.set(name); err != nil {
		return err
	}
	if m := h.netmaps.get(); m != nil {
		m.reapplyPaths()
	}
	return nil
}

// Transport is the pin in force.
func (h *Handle) Transport() string { return h.pin.get() }

// TransportAllowed says whether the policy of the netmap in force allows a transport for this node (and, for the
// relay, names at least one relay). False before the first netmap.
func (h *Handle) TransportAllowed(name string) bool {
	m := h.netmaps.get()
	if m == nil {
		return false
	}
	m.mu.Lock()
	doc := m.transportDocument
	m.mu.Unlock()
	allowed, relays, err := documentTransports(doc)
	if err != nil || !transport.Contains(allowed, name) {
		return false
	}
	return name != transport.DERP || len(relays) > 0
}

// Paths reports what the data plane holds for each of its peers. It is the only honest evidence that a
// transport works: a peer that has handshaken over it.
func (h *Handle) Paths() []PathObservation {
	m := h.netmaps.get()
	if m == nil || m.dev == nil {
		return nil
	}
	var out []PathObservation
	for _, s := range m.dev.SampleAuthenticatedPaths() {
		o := PathObservation{PublicKey: s.PublicKey, LastHandshake: s.LastHandshake, ObservedAt: s.ObservedAt}
		if !s.ObservedAt.IsZero() {
			o.Transport = transport.Scheme(s.Endpoint)
		}
		out = append(out, o)
	}
	return out
}

// reapplyPaths puts the current pin on the peers of the document in force, as a revocation does for its own
// change: the peer set is rebuilt from the held document and handed to the data plane. Nothing changes when the
// node holds no document, or has failed closed (it carries no peer, and the next document applies the pin).
func (m *netmapManager) reapplyPaths() {
	m.applyMu.Lock()
	defer m.applyMu.Unlock()

	m.mu.Lock()
	if m.version == 0 || m.failClosed {
		m.mu.Unlock()
		return
	}
	revoked := make(map[string]uint64, len(m.revoked))
	for k, v := range m.revoked {
		revoked[k] = v
	}
	current := m.peers
	doc := m.transportDocument
	m.mu.Unlock()

	peers, dropped, err := netmapPeers(current, revoked, doc)
	if err != nil {
		return
	}
	peers = m.pin.filterPeers(peers)
	peers, dropped = m.enforceable(peers, dropped, doc)
	peers, dropped = m.withoutUnservedAWG(peers, dropped, current)
	peers, _ = m.settleHandshakes(peers, dropped)
	if err := m.setPeers(m.withKeys(peers)); err != nil {
		return
	}
	m.syncPSKPeers(peers)
}

// DeclaresEndpoints says whether this node has a UDP address to tell the control plane. False means that no peer can
// dial it: a direct path can only come from its own packets, and the app does not give UDP a long wait it cannot win
// (ADR 0044). True before the first netmap, so that nothing is decided without knowing.
func (h *Handle) DeclaresEndpoints() bool {
	m := h.netmaps.get()
	if m == nil {
		return true
	}
	return m.canDeclare()
}
