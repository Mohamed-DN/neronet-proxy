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
