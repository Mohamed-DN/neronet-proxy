package meshnode

import (
	"net/netip"

	"github.com/sovereign/proxy/v4/pkg/control"
)

// ipv6Owners pairs the IPv6 overlay address of this node and of each peer with the IPv4 one, which is the address the
// rules name a device by (acl.NetstackFilter.SetIPv6). WireGuard accepts both from that peer only, so the pair is one
// device. A peer with more addresses of a kind carries other devices, and which belongs to which is not known here: it
// gets no pair, and its IPv6 packets stay denied.
func ipv6Owners(doc *control.NetmapResponse) map[netip.Addr]netip.Addr {
	owners := map[netip.Addr]netip.Addr{}
	twice := map[netip.Addr]bool{}
	add := func(v6, v4 netip.Addr) {
		if _, known := owners[v6]; known || twice[v6] {
			delete(owners, v6)
			twice[v6] = true
			return
		}
		owners[v6] = v4
	}
	v4, err4 := netip.ParseAddr(doc.Self.OverlayIPv4)
	v6, err6 := netip.ParseAddr(doc.Self.OverlayIPv6)
	if err4 == nil && err6 == nil && v4.Is4() && v6.Is6() {
		add(v6, v4)
	}
	for _, p := range doc.Peers {
		var v4s, v6s []netip.Addr
		for _, raw := range p.AllowedIPs {
			prefix, err := netip.ParsePrefix(raw)
			switch {
			case err != nil || !prefix.IsSingleIP():
			case prefix.Addr().Is4():
				v4s = append(v4s, prefix.Addr())
			default:
				v6s = append(v6s, prefix.Addr())
			}
		}
		if !p.Profile && len(v4s) == 1 && len(v6s) == 1 {
			add(v6s[0], v4s[0])
		}
	}
	return owners
}
