package transport

import (
	"net/netip"

	"golang.zx2c4.com/wireguard/conn"
)

// maxSources bounds sources. Only addresses that belong to a peer get in, so it is reached only when peers keep moving.
const maxSources = 4096

// sources remembers which peer sends from an address, so that a node with hundreds of peers does not go through all of
// them for every read. It is a hint and never a permission: the peer is asked again each time whether the address is
// still its own, and must still be a peer. Not safe for concurrent use.
type sources map[netip.AddrPort]*peerState

func (s *sources) peer(m *Mux, tr string, at netip.AddrPort, ep conn.Endpoint) *peerState {
	addr := ep.DstToString()
	if !at.IsValid() {
		return m.incomingPeer(tr, addr)
	}
	if ps := (*s)[at]; ps != nil {
		if m.peerByKey(ps.key) == ps {
			ps.mu.Lock()
			allowed := m.peerAllowsLocked(ps, tr, addr)
			ps.mu.Unlock()
			if allowed {
				return ps
			}
		}
		delete(*s, at)
	}
	ps := m.incomingPeer(tr, addr)
	if ps != nil {
		if *s == nil || len(*s) >= maxSources {
			*s = sources{}
		}
		(*s)[at] = ps
	}
	return ps
}

// addrPortOf is the address of a UDP endpoint; not valid for any other transport.
func addrPortOf(ep conn.Endpoint) netip.AddrPort {
	if u, ok := ep.(*conn.StdNetEndpoint); ok {
		return u.AddrPort
	}
	return netip.AddrPort{}
}
