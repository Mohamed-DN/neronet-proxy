package meshnode

import (
	"net/netip"
	"reflect"
	"slices"
	"strings"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/standin"
	"github.com/sovereign/proxy/v4/pkg/transport"
)

// Making a document narrower, for standin.go. Every function here returns another document and changes none, and what one
// returns lets nothing pass that the document given would not.

// closing is what is to be gone from a document, by key and never by name: a device that has a new key at home must not come
// back with the old one.
type closing struct {
	keys   map[string]bool
	people map[string]bool
	// addresses are the mesh addresses to be gone too, whoever has them.
	addresses map[netip.Addr]bool
}

// without takes devices and people out of a document, with everything in it that lets them in.
func without(doc *control.NetmapResponse, gone closing) *control.NetmapResponse {
	ids, addresses := map[string]bool{}, map[netip.Addr]bool{}
	for a := range gone.addresses {
		addresses[a] = true
	}
	for key := range gone.keys {
		ids[nodeIDOf(key)] = true
	}
	// An id outlives the key it was made from: with a new key it is not what was closed.
	for _, p := range doc.Peers {
		if !gone.keys[normaliseKey(p.PublicKeyHex)] {
			delete(ids, p.NodeID)
		}
	}
	for _, id := range doc.Identities {
		if !gone.keys[normaliseKey(id.PublicKeyHex)] {
			delete(ids, id.NodeID)
		}
	}
	for _, p := range doc.Peers {
		if gone.keys[normaliseKey(p.PublicKeyHex)] {
			ids[p.NodeID] = true
			for _, raw := range p.AllowedIPs {
				if a, single := meshAddress(raw); single {
					addresses[a] = true
				}
			}
		}
	}
	// A device behind a gateway is no peer of this node. The identities say which address is its own.
	for _, id := range doc.Identities {
		if gone.keys[normaliseKey(id.PublicKeyHex)] {
			ids[id.NodeID] = true
		}
		own := make([]netip.Addr, 0, len(id.Addresses))
		for _, raw := range id.Addresses {
			if a, err := netip.ParseAddr(raw); err == nil {
				own = append(own, a.Unmap())
			}
		}
		if ids[id.NodeID] || slices.ContainsFunc(own, func(a netip.Addr) bool { return gone.addresses[a] }) {
			ids[id.NodeID] = true
			for _, a := range own {
				addresses[a] = true
			}
		}
	}
	for _, c := range doc.ExitClients {
		if ids[c.NodeID] {
			for _, raw := range c.AllowedIPs {
				if a, single := meshAddress(raw); single {
					addresses[a] = true
				}
			}
		}
	}
	closed := func(raw string) bool {
		if a, err := netip.ParseAddr(raw); err == nil {
			return addresses[a.Unmap()]
		}
		a, single := meshAddress(raw)
		return single && addresses[a]
	}
	// What the rules refuse stays, or a wider one could let somebody in.
	rules := func(p *acl.CompiledPeerPolicy) *acl.CompiledPeerPolicy {
		if p == nil {
			return nil
		}
		over := func(r acl.CompiledFilterRule) bool {
			a, _ := netip.AddrFromSlice(r.AllowedPeerVIP)
			return r.Action == acl.ActionAccept && addresses[a.Unmap()]
		}
		out := *p
		out.InboundRules = slices.DeleteFunc(slices.Clone(p.InboundRules), over)
		out.OutboundRules = slices.DeleteFunc(slices.Clone(p.OutboundRules), over)
		return &out
	}

	out := *doc
	out.ACL = rules(doc.ACL)
	out.Peers = slices.DeleteFunc(slices.Clone(doc.Peers), func(p control.NetmapPeer) bool { return ids[p.NodeID] })
	for i := range out.Peers {
		p := &out.Peers[i]
		p.AllowedIPs, p.ACL = slices.DeleteFunc(slices.Clone(p.AllowedIPs), closed), rules(p.ACL)
	}
	out.Identities = slices.DeleteFunc(slices.Clone(doc.Identities), func(i control.NetmapIdentity) bool {
		return ids[i.NodeID] || slices.ContainsFunc(i.Addresses, closed)
	})
	out.ExitClients = slices.DeleteFunc(slices.Clone(doc.ExitClients), func(c control.ExitClient) bool {
		return ids[c.NodeID] || slices.ContainsFunc(c.AllowedIPs, closed)
	})
	out.Self.LANNetworks = slices.Clone(doc.Self.LANNetworks)
	for i, n := range out.Self.LANNetworks {
		out.Self.LANNetworks[i].Clients = slices.DeleteFunc(slices.Clone(n.Clients), func(c control.LANClient) bool {
			return ids[c.NodeID] || slices.ContainsFunc(c.Addresses, closed)
		})
	}
	if s := doc.Self.SharedScreen; s != nil {
		screen := *s
		screen.People = slices.DeleteFunc(slices.Clone(s.People), func(g control.ScreenGuest) bool { return gone.people[g.ID] })
		screen.Devices = slices.DeleteFunc(slices.Clone(s.Devices), func(g control.ScreenGuest) bool { return ids[g.ID] })
		out.Self.SharedScreen = &screen
	}
	return &out
}

// meshAddress reads a prefix that is one address of the mesh.
func meshAddress(raw string) (netip.Addr, bool) {
	p, err := netip.ParsePrefix(strings.TrimSpace(raw))
	if err != nil || !p.IsSingleIP() || !isOverlayAddr(p.Addr().Unmap()) {
		return netip.Addr{}, false
	}
	return p.Addr().Unmap(), true
}

// nothingOf is a document for a node that is itself out of the mesh. Its internet traffic still has no other way than the
// exit it had.
func nothingOf(doc *control.NetmapResponse) *control.NetmapResponse {
	return &control.NetmapResponse{
		Version: doc.Version, GeneratedAtUnix: doc.GeneratedAtUnix, MaxStalenessSeconds: doc.MaxStalenessSeconds,
		Self: control.NetmapSelf{OverlayIPv4: doc.Self.OverlayIPv4, OverlayIPv6: doc.Self.OverlayIPv6, MTU: doc.Self.MTU,
			ListenPort: doc.Self.ListenPort},
		RevokedKeys: doc.RevokedKeys, UseExit: doc.UseExit, StandIn: doc.StandIn,
		TransportPolicyVersion: doc.TransportPolicyVersion, AllowedTransports: doc.AllowedTransports, RelayCandidates: doc.RelayCandidates,
	}
}

// narrowedByState leaves the peers, addresses and rules that home's word has too. That word knows only addresses of the
// mesh, so what a peer carries besides goes with the peer alone.
func narrowedByState(doc *control.NetmapResponse, state *standin.NodeState) *control.NetmapResponse {
	known := make(map[string]standin.StatePeer, len(state.Peers))
	for _, p := range state.Peers {
		known[p.PublicKey] = p
	}
	gone := closing{keys: map[string]bool{}, addresses: map[netip.Addr]bool{}}
	for _, p := range doc.Peers {
		key := normaliseKey(p.PublicKeyHex)
		there, ok := known[key]
		if !ok {
			gone.keys[key] = true
			continue
		}
		may := map[netip.Addr]bool{}
		for _, raw := range there.Overlay {
			if a, single := meshAddress(raw); single {
				may[a] = true
			}
		}
		had, left := 0, 0
		for _, raw := range p.AllowedIPs {
			if a, single := meshAddress(raw); single {
				had++
				if may[a] {
					left++
				} else {
					gone.addresses[a] = true
				}
			}
		}
		if had > 0 && left == 0 {
			gone.keys[key] = true
		}
	}
	out := without(doc, gone)
	out.ACL = acl.Both(out.ACL, state.ACL)
	for i := range out.Peers {
		p := &out.Peers[i]
		if there := known[normaliseKey(p.PublicKeyHex)]; there.ACL != nil {
			p.ACL = acl.Both(p.ACL, there.ACL)
		}
	}
	return out
}

// stateRules is what ends in home's word, as a document, for endsOf and withoutEnded. Its peers go by their key.
func stateRules(state *standin.NodeState) *control.NetmapResponse {
	if state == nil {
		return nil
	}
	doc := &control.NetmapResponse{ACL: state.ACL}
	for _, p := range state.Peers {
		doc.Peers = append(doc.Peers, control.NetmapPeer{NodeID: p.PublicKey, AllowedIPs: p.Overlay, EndsAt: p.EndsAt, ACL: p.ACL})
	}
	return doc
}

func stateWithoutEnded(state *standin.NodeState, now time.Time) *standin.NodeState {
	rules := withoutEnded(stateRules(state), now)
	out := *state
	left := make(map[string]control.NetmapPeer, len(rules.Peers))
	for _, p := range rules.Peers {
		left[p.NodeID] = p
	}
	out.ACL = rules.ACL
	out.Peers = slices.DeleteFunc(slices.Clone(state.Peers), func(p standin.StatePeer) bool { return left[p.PublicKey].NodeID == "" })
	for i := range out.Peers {
		out.Peers[i].ACL = left[out.Peers[i].PublicKey].ACL
	}
	return &out
}

// inBoth are the entries of a that b has just the same.
func inBoth[T any](a, b []T) []T {
	return slices.DeleteFunc(slices.Clone(a), func(x T) bool {
		return !slices.ContainsFunc(b, func(y T) bool { return reflect.DeepEqual(x, y) })
	})
}

// narrowed is doc less everything that a later document of home does not have. What was added or opened there waits; new
// addresses of a peer that is in both are taken.
func narrowed(doc, later *control.NetmapResponse) *control.NetmapResponse {
	there := make(map[string]control.NetmapPeer, len(later.Peers))
	for _, p := range later.Peers {
		there[normaliseKey(p.PublicKeyHex)] = p
	}
	gone := closing{keys: map[string]bool{}}
	out := *doc
	out.Peers = slices.Clone(doc.Peers)
	for i := range out.Peers {
		p := &out.Peers[i]
		key := normaliseKey(p.PublicKeyHex)
		q, ok := there[key]
		if !ok || p.NodeID != q.NodeID || p.Profile != q.Profile || p.PresharedKeyHex != q.PresharedKeyHex ||
			p.VlessUUID != q.VlessUUID || p.AccessMethod != q.AccessMethod {
			gone.keys[key] = true
			continue
		}
		p.AllowedIPs = inBoth(p.AllowedIPs, q.AllowedIPs)
		p.Endpoints, p.RelayHomes = q.Endpoints, q.RelayHomes
		if doc.TransportPolicyVersion == later.TransportPolicyVersion {
			p.AllowedTransports = transport.Intersect(p.AllowedTransports, q.AllowedTransports)
		}
		p.EndsAt = acl.EarlierEnd(p.EndsAt, q.EndsAt)
		p.ACL = acl.Both(p.ACL, q.ACL)
		if !reflect.DeepEqual(p.Exit, q.Exit) {
			p.Exit = nil
		}
		p.LANAccess = inBoth(p.LANAccess, q.LANAccess)
	}
	out.Version, out.GeneratedAtUnix = later.Version, later.GeneratedAtUnix
	if later.MaxStalenessSeconds > 0 && (out.MaxStalenessSeconds <= 0 || later.MaxStalenessSeconds < out.MaxStalenessSeconds) {
		out.MaxStalenessSeconds = later.MaxStalenessSeconds
	}
	if later.MembershipList != "" {
		out.MembershipList = later.MembershipList
	}
	if doc.TransportPolicyVersion == later.TransportPolicyVersion {
		out.AllowedTransports = transport.Intersect(doc.AllowedTransports, later.AllowedTransports)
	}
	out.RelayCandidates = inBoth(doc.RelayCandidates, later.RelayCandidates)
	out.ACL = acl.Both(doc.ACL, later.ACL)
	out.Routes = inBoth(doc.Routes, later.Routes)
	out.ExitClients = inBoth(doc.ExitClients, later.ExitClients)
	out.Identities = inBoth(doc.Identities, later.Identities)
	out.RevokedKeys = slices.Concat(doc.RevokedKeys, later.RevokedKeys)
	if doc.DNS != nil {
		dns := *doc.DNS
		dns.Services = nil
		if later.DNS != nil {
			dns.Services = inBoth(doc.DNS.Services, later.DNS.Services)
		}
		out.DNS = &dns
	}
	out.Self = narrowedSelf(doc.Self, later.Self)
	return without(&out, gone)
}

// narrowedSelf keeps the filter for names, the names of the home and an exit that is gone as they were: to take those away would open something.
func narrowedSelf(a, b control.NetmapSelf) control.NetmapSelf {
	out := a
	if b.Awg == nil {
		out.Awg = nil
	}
	if b.Vless == nil {
		out.Vless = nil
	}
	out.RouterPort = a.RouterPort && b.RouterPort
	out.LANShares = inBoth(a.LANShares, b.LANShares)
	out.LANAccess = inBoth(a.LANAccess, b.LANAccess)
	out.LANNetworks = nil
	for _, n := range a.LANNetworks {
		i := slices.IndexFunc(b.LANNetworks, func(o control.LANNetwork) bool { return o.Network == n.Network && o.Mapped == n.Mapped })
		if i >= 0 {
			n.Clients = inBoth(n.Clients, b.LANNetworks[i].Clients)
			out.LANNetworks = append(out.LANNetworks, n)
		}
	}
	out.DoorPages = inBoth(a.DoorPages, b.DoorPages)
	out.EntrancePages = inBoth(a.EntrancePages, b.EntrancePages)
	out.DoorLinks = inBoth(a.DoorLinks, b.DoorLinks)
	// From these addresses nobody opens a page without a link, so more of them is less.
	out.DoorEntrances = slices.Concat(a.DoorEntrances, b.DoorEntrances)
	slices.Sort(out.DoorEntrances)
	out.DoorEntrances = slices.Compact(out.DoorEntrances)
	if a.SharedScreen != nil {
		out.SharedScreen = nil
		if b.SharedScreen != nil {
			screen := *a.SharedScreen
			screen.People = inBoth(screen.People, b.SharedScreen.People)
			screen.Devices = inBoth(screen.Devices, b.SharedScreen.Devices)
			out.SharedScreen = &screen
		}
	}
	return out
}
