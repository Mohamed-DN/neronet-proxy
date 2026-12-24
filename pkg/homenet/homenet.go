// Package homenet finds the private network this machine is in.
package homenet

import (
	"net"
	"net/netip"
)

// Address is this machine's address on its own network, as a first suggestion; empty when there is none.
func Address() string {
	// No packet leaves: connecting a UDP socket only makes the system choose the way out.
	c, err := net.Dial("udp4", "192.0.2.1:9")
	if err != nil {
		return ""
	}
	defer func() { _ = c.Close() }()
	ip := c.LocalAddr().(*net.UDPAddr).AddrPort().Addr()
	if ip.IsLoopback() {
		return ""
	}
	return ip.String()
}

// Network is the private network Address belongs to, in CIDR form; empty when it is in none.
func Network() string { return Of(Address(), Interfaces()) }

// Of is the private network in CIDR form that an address of this machine belongs to.
func Of(address string, mine []netip.Prefix) string {
	a, err := netip.ParseAddr(address)
	if err != nil || !a.Is4() || !a.IsPrivate() {
		return ""
	}
	for _, p := range mine {
		if p.Addr() != a {
			continue
		}
		// An interface can claim more than a private range, and the node would refuse that.
		if widest := map[byte]int{10: 8, 172: 12, 192: 16}[a.As4()[0]]; p.Bits() < widest {
			p = netip.PrefixFrom(a, widest)
		}
		return p.Masked().String()
	}
	return ""
}

// Interfaces lists the addresses of this machine, each with the size of its network.
func Interfaces() []netip.Prefix {
	var mine []netip.Prefix
	addrs, _ := net.InterfaceAddrs()
	for _, a := range addrs {
		if p, err := netip.ParsePrefix(a.String()); err == nil {
			mine = append(mine, p)
		}
	}
	return mine
}
