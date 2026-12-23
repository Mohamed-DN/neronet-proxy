package acl

import (
	"net"
	"net/netip"
	"testing"
)

// After a start nobody saw who opened a connection that is already going. When a rule lets the peer open it, it is the
// peer's, and ends with the rule, whichever of the device's two addresses it uses.
func TestAConnectionOfUnknownOriginEndsWithTheRuleOnBothAddresses(t *testing.T) {
	self6, peer6 := net.ParseIP("fd00::1"), net.ParseIP("fd00::2")
	for name, ends := range map[string][2]net.IP{"IPv4": {tcpSelf, tcpPeer}, "IPv6": {self6, peer6}} {
		nf := NewNetstackFilter()
		nf.SetIPv6(map[netip.Addr]netip.Addr{addrOf(self6): addrOf(tcpSelf), addrOf(peer6): addrOf(tcpPeer)})
		nf.UpdatePolicy(tcpPolicy(everyPort(), onePort(22)))
		self, peer := ends[0], ends[1]
		if err := nf.EvaluateOutboundPacket(self, 22, peer, 6000, ProtocolTCP, TCPAck); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if err := nf.EvaluateInboundPacket(peer, 6000, self, 22, ProtocolTCP, TCPAck); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		nf.UpdatePolicy(tcpPolicy(everyPort(), nil))
		if nf.EvaluateInboundPacket(peer, 6000, self, 22, ProtocolTCP, TCPAck) == nil {
			t.Errorf("%s: the peer's connection outlived the rule that allowed it", name)
		}
	}
}

var (
	ownIPv6, peerIPv6 = net.ParseIP("fd00::1"), net.ParseIP("fd00::2")
	otherPeer         = net.ParseIP("100.64.0.3")
)

// The network map says that the peer's IPv6 address belongs to the device with this IPv4 address.
func peerIPv6Is(owner net.IP) map[netip.Addr]netip.Addr {
	return map[netip.Addr]netip.Addr{addrOf(ownIPv6): addrOf(tcpSelf), addrOf(peerIPv6): addrOf(owner)}
}

func TestAnIPv6AddressOutsideTheMapIsRefused(t *testing.T) {
	in := func(nf *NetstackFilter, to net.IP) error {
		return nf.EvaluateInboundPacket(peerIPv6, 6000, to, 22, ProtocolTCP, TCPSyn)
	}
	out := func(nf *NetstackFilter) error {
		return nf.EvaluateOutboundPacket(ownIPv6, 6001, peerIPv6, 22, ProtocolTCP, TCPSyn)
	}
	nf := NewNetstackFilter()
	nf.UpdatePolicy(tcpPolicy(everyPort(), everyPort()))
	if in(nf, ownIPv6) == nil || out(nf) == nil {
		t.Error("a packet passed before the filter knew any IPv6 address")
	}
	nf.SetIPv6(peerIPv6Is(tcpPeer))
	if err := in(nf, ownIPv6); err != nil {
		t.Fatal(err)
	}
	if err := out(nf); err != nil {
		t.Fatal(err)
	}
	if in(nf, net.ParseIP("fd00::9")) == nil {
		t.Error("a packet to an address that is not in the map passed")
	}
	// The peer is known, this node's own address is not.
	nf.SetIPv6(map[netip.Addr]netip.Addr{addrOf(peerIPv6): addrOf(tcpPeer)})
	if in(nf, ownIPv6) == nil {
		t.Error("a packet passed to an address that the map does not give this node")
	}
}

func TestADropForADeviceStopsItsIPv6(t *testing.T) {
	drop := []CompiledFilterRule{reachRule("100.64.0.2", ProtocolALL, 0, 65535, ActionDrop)}
	in := func(nf *NetstackFilter, from, to uint16, flags TCPFlags) error {
		return nf.EvaluateInboundPacket(peerIPv6, from, ownIPv6, to, ProtocolTCP, flags)
	}
	out := func(nf *NetstackFilter, from, to uint16, flags TCPFlags) error {
		if nf.IsAnswerPacket(ownIPv6, from, peerIPv6, to, ProtocolTCP, flags) {
			return nil
		}
		return nf.EvaluateOutboundPacket(ownIPv6, from, peerIPv6, to, ProtocolTCP, flags)
	}
	nf := NewNetstackFilter()
	nf.SetIPv6(peerIPv6Is(tcpPeer))
	nf.UpdatePolicy(tcpPolicy(everyPort(), everyPort()))
	// One connection from each side: the peer's to port 22, this node's to port 443.
	for _, err := range []error{
		in(nf, 6000, 22, TCPSyn), out(nf, 22, 6000, TCPSyn|TCPAck), in(nf, 6000, 22, TCPAck),
		out(nf, 7000, 443, TCPSyn), in(nf, 443, 7000, TCPSyn|TCPAck), out(nf, 7000, 443, TCPAck),
	} {
		if err != nil {
			t.Fatal(err)
		}
	}
	// The DROP comes first and an ACCEPT for everything after it.
	nf.UpdatePolicy(tcpPolicy(append(drop, everyPort()...), append(drop, everyPort()...)))
	for name, err := range map[string]error{
		"a new connection from the peer":      in(nf, 6001, 22, TCPSyn),
		"a new connection to the peer":        out(nf, 7001, 443, TCPSyn),
		"the peer's connection, its packets":  in(nf, 6000, 22, TCPAck),
		"the peer's connection, the answers":  out(nf, 22, 6000, TCPAck),
		"this node's connection, its packets": out(nf, 7000, 443, TCPAck),
		"this node's connection, the answers": in(nf, 443, 7000, TCPAck),
	} {
		if err == nil {
			t.Errorf("%s: passed", name)
		}
	}
}

func TestAnIPv6AddressThatMovesFollowsItsNewDevice(t *testing.T) {
	forOther := []CompiledFilterRule{reachRule("100.64.0.3", ProtocolTCP, 443, 443, ActionAccept)}
	nf := NewNetstackFilter()
	nf.SetIPv6(peerIPv6Is(tcpPeer))
	// The node may open connections to port 443 of both devices. Only the first may open one to this node.
	nf.UpdatePolicy(tcpPolicy(append(everyPort(), forOther...), everyPort()))
	in := func(from, to uint16, flags TCPFlags) error {
		return nf.EvaluateInboundPacket(peerIPv6, from, ownIPv6, to, ProtocolTCP, flags)
	}
	for _, err := range []error{
		in(6000, 22, TCPSyn), in(6000, 22, TCPAck),
		nf.EvaluateOutboundPacket(ownIPv6, 7000, peerIPv6, 443, ProtocolTCP, TCPSyn),
		in(443, 7000, TCPSyn|TCPAck),
	} {
		if err != nil {
			t.Fatal(err)
		}
	}
	// The same map again changes nothing.
	nf.SetIPv6(peerIPv6Is(tcpPeer))
	if err := in(443, 7000, TCPAck); err != nil {
		t.Fatal(err)
	}

	nf.RetireIPv6(peerIPv6Is(tcpPeer))
	if err := in(443, 7000, TCPAck); err != nil {
		t.Fatalf("an address that stays was taken away: %v", err)
	}
	nf.RetireIPv6(peerIPv6Is(otherPeer))
	if in(6001, 22, TCPSyn) == nil || in(443, 7000, TCPAck) == nil {
		t.Error("an address on its way to another device still has rules")
	}
	nf.SetIPv6(peerIPv6Is(otherPeer))
	if in(6001, 22, TCPSyn) == nil || in(6000, 22, TCPAck) == nil {
		t.Error("the new device got in by the old one's rules")
	}
	if nf.IsAnswer(ownIPv6, 22, peerIPv6, 6000, ProtocolTCP) {
		t.Error("the new device gets the answers meant for the old one")
	}
	if in(443, 7000, TCPAck) == nil {
		t.Error("the new device spoke in a connection opened to the old one")
	}
	if err := nf.EvaluateOutboundPacket(ownIPv6, 7001, peerIPv6, 443, ProtocolTCP, TCPSyn); err != nil {
		t.Errorf("the new device's own rule does not count: %v", err)
	}
	if err := in(443, 7001, TCPSyn|TCPAck); err != nil {
		t.Error(err)
	}
	if nf.EvaluateOutboundPacket(ownIPv6, 7002, peerIPv6, 22, ProtocolTCP, TCPSyn) == nil {
		t.Error("the old device's rule still lets this node reach the address")
	}
}
