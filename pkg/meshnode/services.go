package meshnode

import (
	"net/netip"
	"slices"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
)

// ServiceAddressCapability tells the control plane that this node knows services with an address of their own (ADR 0065):
// it can open them, serve them, and pass on what the devices behind it send them.
const ServiceAddressCapability = "service-address-v1"

// ServiceHomeAddressCapability tells it that a phone behind this node can also open a thing of the home network at the
// address it has there (ADR 0067).
const ServiceHomeAddressCapability = "service-home-address-v1"

// serviceAddresses reads those of a document. The data plane leaves out what is none.
func serviceAddresses(doc *control.NetmapResponse) []dataplane.ServiceAddress {
	if doc == nil || doc.DNS == nil {
		return nil
	}
	var out []dataplane.ServiceAddress
	for _, s := range doc.DNS.Services {
		at, err := netip.ParseAddr(s.At)
		node, nodeErr := netip.ParseAddr(s.Address)
		if err != nil || nodeErr != nil || !dataplane.ServicePool.Contains(at) {
			continue
		}
		proto := dataplane.ProtoTCP
		if s.Protocol == "UDP" {
			proto = dataplane.ProtoUDP
		}
		home, _ := netip.ParseAddrPort(s.Home) // empty for most
		out = append(out, dataplane.ServiceAddress{Home: home, Proto: uint8(proto),
			At: netip.AddrPortFrom(at, s.AtPort), Node: netip.AddrPortFrom(node, s.Port), Page: s.Page})
	}
	return out
}

// withServices routes the address of each service to the peer that has the address behind it, and to no other: where a
// service is follows from who holds its device's address, which an owner may have signed (ADR 0047).
func withServices(peers []dataplane.Peer, services []dataplane.ServiceAddress) []dataplane.Peer {
	if len(services) == 0 {
		return peers
	}
	out, given := slices.Clone(peers), map[netip.Addr]bool{}
	for i, p := range out {
		if p.Profile {
			continue
		}
		for _, s := range services {
			if !given[s.At.Addr()] && slices.Contains(p.AllowedIPs, netip.PrefixFrom(s.Node.Addr(), 32)) {
				given[s.At.Addr()] = true
				out[i].AllowedIPs = append(slices.Clone(out[i].AllowedIPs), netip.PrefixFrom(s.At.Addr(), 32))
			}
		}
	}
	return out
}

// installServices tells the data plane what the addresses stand for. Callers hold applyMu.
func (m *netmapManager) installServices(doc *control.NetmapResponse, services []dataplane.ServiceAddress) {
	if m.setServices == nil {
		return
	}
	m.installPages(doc)
	if doc == nil {
		m.setServices(nil)
		return
	}
	var local []netip.Addr
	if a, err := netip.ParseAddr(doc.Self.OverlayIPv4); err == nil {
		local = append(local, a)
	}
	m.setServices(dataplane.NewServiceTable(services, local...))
}
