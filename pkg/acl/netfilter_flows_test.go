package acl

import (
	"net"
	"testing"
	"time"
)

func TestOnlyTheExactReverseOfAFlowIsAnAnswer(t *testing.T) {
	self, peer := net.ParseIP("100.64.0.1"), net.ParseIP("100.64.0.2")
	nf := NewNetstackFilter()
	nf.UpdatePolicy(&CompiledPeerPolicy{OverlayIPv4: self, OutboundRules: []CompiledFilterRule{
		reachRule("100.64.0.2", ProtocolALL, 0, 65535, ActionAccept)}})
	// A later fragment has no ports.
	if err := nf.EvaluateOutbound4Tuple(self, 0, peer, 0, ProtocolUDP); err != nil {
		t.Fatal(err)
	}
	if err := nf.EvaluateInbound(peer, 0, 0, ProtocolUDP); err != nil {
		t.Errorf("a fragment in return: %v", err)
	}
	for _, port := range []uint16{1, 53, 2049, 65535} {
		if nf.EvaluateInbound(peer, 0, port, ProtocolUDP) == nil || nf.EvaluateInbound(peer, port, port, ProtocolUDP) == nil {
			t.Errorf("port %d is open", port)
		}
	}
	// ICMP has no ports in either direction.
	if err := nf.EvaluateOutbound4Tuple(self, 0, peer, 0, ProtocolICMP); err != nil {
		t.Fatal(err)
	}
	if err := nf.EvaluateInbound(peer, 0, 0, ProtocolICMP); err != nil {
		t.Errorf("an echo reply: %v", err)
	}
}

func TestANewPolicyEndsTheFlowsItNoLongerAllows(t *testing.T) {
	self, kept, cut := net.ParseIP("100.64.0.1"), net.ParseIP("100.64.0.2"), net.ParseIP("100.64.0.3")
	rules := func(peers ...string) *CompiledPeerPolicy {
		p := &CompiledPeerPolicy{OverlayIPv4: self}
		for _, a := range peers {
			p.OutboundRules = append(p.OutboundRules, reachRule(a, ProtocolTCP, 443, 443, ActionAccept))
			p.InboundRules = append(p.InboundRules, reachRule(a, ProtocolTCP, 22, 22, ActionAccept))
		}
		return p
	}
	nf := NewNetstackFilter()
	nf.UpdatePolicy(rules("100.64.0.2", "100.64.0.3"))
	for _, peer := range []net.IP{kept, cut} {
		if err := nf.EvaluateOutbound4Tuple(self, 5000, peer, 443, ProtocolTCP); err != nil {
			t.Fatal(err)
		}
		if err := nf.EvaluateInboundAnswerable(peer, 6000, self, 22, ProtocolTCP); err != nil {
			t.Fatal(err)
		}
	}
	nf.UpdatePolicy(rules("100.64.0.2"))
	for _, c := range []struct {
		peer net.IP
		want bool
	}{{kept, true}, {cut, false}} {
		if got := nf.EvaluateInbound(c.peer, 443, 5000, ProtocolTCP) == nil; got != c.want {
			t.Errorf("%s: reply let in = %v, want %v", c.peer, got, c.want)
		}
		if got := nf.IsAnswer(self, 22, c.peer, 6000, ProtocolTCP); got != c.want {
			t.Errorf("%s: answer let out = %v, want %v", c.peer, got, c.want)
		}
	}
	nf.UpdatePolicy(nil)
	if nf.EvaluateInbound(kept, 443, 5000, ProtocolTCP) == nil || nf.IsAnswer(self, 22, kept, 6000, ProtocolTCP) {
		t.Error("flows outlive the policy")
	}
}

func TestOneDeviceCannotUseUpTheFilterOfAnother(t *testing.T) {
	self, busy, quiet := net.ParseIP("100.64.0.1"), net.ParseIP("100.64.0.2"), net.ParseIP("100.64.0.3")
	nf := NewNetstackFilter()
	nf.UpdatePolicy(&CompiledPeerPolicy{OverlayIPv4: self, InboundRules: []CompiledFilterRule{
		reachRule("100.64.0.2", ProtocolUDP, 53, 53, ActionAccept), reachRule("100.64.0.3", ProtocolUDP, 53, 53, ActionAccept)}})
	in := func(peer net.IP, port int) {
		if err := nf.EvaluateInboundAnswerable(peer, uint16(port), self, 53, ProtocolUDP); err != nil {
			t.Fatal(err)
		}
	}
	const packets = 20000
	measure := func() time.Duration {
		begin := time.Now()
		for range packets {
			in(quiet, 1000)
		}
		return time.Since(begin) / packets
	}
	alone := measure()
	for port := 1; port < 65535; port++ {
		in(busy, port)
	}
	shared := measure()
	t.Logf("per packet: %v alone, %v next to a device with 65,000 flows", alone, shared)
	if shared > 20*alone+5*time.Microsecond {
		t.Errorf("a packet costs %v next to a busy device, %v alone", shared, alone)
	}
	if !nf.IsAnswer(self, 53, quiet, 1000, ProtocolUDP) {
		t.Error("the quiet device lost its flow")
	}
}

// The node may send to the peer on any port, and the peer may open one: the case where a flow could change hands.
func TestAFlowThePeerOpenedStaysUnderTheInboundRules(t *testing.T) {
	self, peer := net.ParseIP("100.64.0.1"), net.ParseIP("100.64.0.2")
	policy := func(inbound ...CompiledFilterRule) *CompiledPeerPolicy {
		return &CompiledPeerPolicy{OverlayIPv4: self, InboundRules: inbound,
			OutboundRules: []CompiledFilterRule{reachRule("100.64.0.2", ProtocolALL, 0, 65535, ActionAccept)}}
	}
	for _, proto := range []Protocol{ProtocolTCP, ProtocolUDP} {
		for name, after := range map[string]*CompiledPeerPolicy{
			"rule removed": policy(), "rule turned into a drop": policy(reachRule("100.64.0.2", proto, 22, 22, ActionDrop)),
		} {
			nf := NewNetstackFilter()
			nf.UpdatePolicy(policy(reachRule("100.64.0.2", proto, 22, 22, ActionAccept)))
			arrive := func() error { return nf.EvaluateInboundAnswerable(peer, 6000, self, 22, proto) }
			answer := func() {
				if err := nf.EvaluateOutbound4Tuple(self, 22, peer, 6000, proto); err != nil {
					t.Fatal(err)
				}
			}
			if err := arrive(); err != nil {
				t.Fatal(err)
			}
			answer()
			nf.UpdatePolicy(after)
			for range 3 {
				answer()
				if arrive() == nil {
					t.Errorf("%s, %s: the peer's flow goes on", proto, name)
					break
				}
			}
			if err := nf.EvaluateOutbound4Tuple(self, 7000, peer, 22, proto); err != nil {
				t.Fatal(err)
			}
			if err := nf.EvaluateInboundAnswerable(peer, 22, self, 7000, proto); err != nil {
				t.Errorf("%s, %s: the reply to this node's own flow: %v", proto, name, err)
			}
		}
	}
}

func TestAPeersExpiredFlowDoesNotBlockThisNodesOwn(t *testing.T) {
	self, peer := net.ParseIP("100.64.0.1"), net.ParseIP("100.64.0.2")
	out := []CompiledFilterRule{reachRule("100.64.0.2", ProtocolALL, 0, 65535, ActionAccept)}
	nf := NewNetstackFilter()
	nf.SetConntrackTTL(40 * time.Millisecond)
	nf.UpdatePolicy(&CompiledPeerPolicy{OverlayIPv4: self, OutboundRules: out, InboundRules: out})
	if err := nf.EvaluateInboundAnswerable(peer, 0, self, 0, ProtocolICMP); err != nil {
		t.Fatal(err)
	}
	nf.UpdatePolicy(&CompiledPeerPolicy{OverlayIPv4: self, OutboundRules: out})
	for end := time.Now().Add(80 * time.Millisecond); time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
		_ = nf.EvaluateOutbound4Tuple(self, 0, peer, 0, ProtocolICMP)
	}
	if err := nf.EvaluateInboundAnswerable(peer, 0, self, 0, ProtocolICMP); err != nil {
		t.Errorf("the echo reply is refused: %v", err)
	}
}

func TestAReplyIsForTheAddressThatSent(t *testing.T) {
	self, peer := net.ParseIP("100.64.0.1"), net.ParseIP("100.64.0.2")
	nf := NewNetstackFilter()
	nf.UpdatePolicy(&CompiledPeerPolicy{OverlayIPv4: self, OutboundRules: []CompiledFilterRule{
		reachRule("100.64.0.2", ProtocolTCP, 443, 443, ActionAccept)}})
	if err := nf.EvaluateOutbound4Tuple(self, 5000, peer, 443, ProtocolTCP); err != nil {
		t.Fatal(err)
	}
	if nf.EvaluateInboundAnswerable(peer, 443, net.ParseIP("192.168.1.5"), 5000, ProtocolTCP) == nil {
		t.Error("a packet for another address counts as the reply")
	}
	if err := nf.EvaluateInboundAnswerable(peer, 443, self, 5000, ProtocolTCP); err != nil {
		t.Error(err)
	}
}

func TestAFlowThisNodeOpenedStaysItsOwn(t *testing.T) {
	self, peer := net.ParseIP("100.64.0.1"), net.ParseIP("100.64.0.2")
	open := []CompiledFilterRule{reachRule("100.64.0.2", ProtocolALL, 0, 65535, ActionAccept)}
	both := &CompiledPeerPolicy{OverlayIPv4: self, InboundRules: open, OutboundRules: open}
	nf := NewNetstackFilter()
	nf.SetConntrackTTL(40 * time.Millisecond)
	send := func() { _ = nf.EvaluateOutbound4Tuple(self, 5000, peer, 443, ProtocolTCP) }
	reply := func() error { return nf.EvaluateInboundAnswerable(peer, 443, self, 5000, ProtocolTCP) }
	nf.UpdatePolicy(both)
	send()
	nf.UpdatePolicy(&CompiledPeerPolicy{OverlayIPv4: self, InboundRules: open})
	if err := reply(); err != nil { // by the inbound rule, while the outbound one is away
		t.Fatal(err)
	}
	nf.UpdatePolicy(&CompiledPeerPolicy{OverlayIPv4: self, OutboundRules: open})
	for end := time.Now().Add(100 * time.Millisecond); time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
		send()
		if err := reply(); err != nil {
			t.Fatal(err)
		}
	}
}
