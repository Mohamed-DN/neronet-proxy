package acl

import (
	"net"
	"testing"
	"time"
)

var tcpSelf, tcpPeer = net.ParseIP("100.64.0.1"), net.ParseIP("100.64.0.2")

func tcpPolicy(outbound, inbound []CompiledFilterRule) *CompiledPeerPolicy {
	return &CompiledPeerPolicy{OverlayIPv4: tcpSelf, OutboundRules: outbound, InboundRules: inbound}
}

func onePort(port uint16) []CompiledFilterRule {
	return []CompiledFilterRule{reachRule("100.64.0.2", ProtocolTCP, port, port, ActionAccept)}
}

func everyPort() []CompiledFilterRule {
	return []CompiledFilterRule{reachRule("100.64.0.2", ProtocolALL, 0, 65535, ActionAccept)}
}

// A filter whose brief memory is over at once, as after a long silence.
func quietFilter() *NetstackFilter {
	nf := NewNetstackFilter()
	nf.conntrackTTL = time.Millisecond
	return nf
}

const silence = 5 * time.Millisecond

func TestASilentTCPConnectionIsStillAnswered(t *testing.T) {
	t.Run("this node serves", func(t *testing.T) {
		nf := quietFilter()
		nf.UpdatePolicy(tcpPolicy(nil, onePort(22)))
		if err := nf.EvaluateInboundPacket(tcpPeer, 6000, tcpSelf, 22, ProtocolTCP, TCPSyn); err != nil {
			t.Fatal(err)
		}
		time.Sleep(silence)
		if !nf.IsAnswer(tcpSelf, 22, tcpPeer, 6000, ProtocolTCP) {
			t.Error("the server cannot speak to a quiet client")
		}
	})
	t.Run("this node is the client", func(t *testing.T) {
		nf := quietFilter()
		nf.UpdatePolicy(tcpPolicy(onePort(22), nil))
		if err := nf.EvaluateOutboundPacket(tcpSelf, 6000, tcpPeer, 22, ProtocolTCP, TCPSyn); err != nil {
			t.Fatal(err)
		}
		time.Sleep(silence)
		if err := nf.EvaluateInboundPacket(tcpPeer, 22, tcpSelf, 6000, ProtocolTCP, TCPAck); err != nil {
			t.Errorf("the quiet client does not hear the server: %v", err)
		}
	})
	t.Run("not after its end", func(t *testing.T) {
		for _, end := range []TCPFlags{TCPFin | TCPAck, TCPRst} {
			nf := quietFilter()
			nf.UpdatePolicy(tcpPolicy(onePort(22), nil))
			for _, flags := range []TCPFlags{TCPSyn, TCPAck, end} {
				if err := nf.EvaluateOutboundPacket(tcpSelf, 6000, tcpPeer, 22, ProtocolTCP, flags); err != nil {
					t.Fatal(err)
				}
			}
			if nf.conntrack.lasting.Len() != 0 {
				t.Errorf("%#x: a connection that is over is remembered for hours", end)
			}
			time.Sleep(silence)
			if nf.EvaluateInboundPacket(tcpPeer, 22, tcpSelf, 6000, ProtocolTCP, TCPAck) == nil {
				t.Errorf("%#x: the port is still open", end)
			}
		}
	})
	t.Run("UDP is forgotten as before", func(t *testing.T) {
		nf := quietFilter()
		nf.UpdatePolicy(tcpPolicy(everyPort(), nil))
		if err := nf.EvaluateOutboundPacket(tcpSelf, 6000, tcpPeer, 53, ProtocolUDP, 0); err != nil {
			t.Fatal(err)
		}
		time.Sleep(silence)
		if nf.EvaluateInboundPacket(tcpPeer, 53, tcpSelf, 6000, ProtocolUDP, 0) == nil {
			t.Error("a reply came in after the flow expired")
		}
	})
}

func TestTheEndThatOpensATCPConnectionOwnsIt(t *testing.T) {
	in := func(nf *NetstackFilter, flags TCPFlags) error {
		return nf.EvaluateInboundPacket(tcpPeer, 6000, tcpSelf, 22, ProtocolTCP, flags)
	}
	out := func(nf *NetstackFilter, flags TCPFlags) error {
		return nf.EvaluateOutboundPacket(tcpSelf, 22, tcpPeer, 6000, ProtocolTCP, flags)
	}
	open := func() *NetstackFilter {
		nf := quietFilter()
		nf.UpdatePolicy(tcpPolicy(everyPort(), onePort(22)))
		if err := in(nf, TCPSyn); err != nil {
			t.Fatal(err)
		}
		if err := out(nf, TCPSyn|TCPAck); err != nil {
			t.Fatal(err)
		}
		time.Sleep(silence)
		return nf
	}
	t.Run("the peer's stays the peer's", func(t *testing.T) {
		nf := open()
		if err := out(nf, TCPAck); err != nil {
			t.Fatal(err)
		}
		nf.UpdatePolicy(tcpPolicy(everyPort(), nil))
		_ = out(nf, TCPAck)
		if in(nf, TCPAck) == nil {
			t.Error("the connection outlived the rule that let it in")
		}
	})
	t.Run("a new one from here is this node's", func(t *testing.T) {
		nf := open()
		nf.UpdatePolicy(tcpPolicy(everyPort(), nil))
		if err := out(nf, TCPSyn); err != nil {
			t.Fatal(err)
		}
		if err := in(nf, TCPSyn|TCPAck); err != nil {
			t.Errorf("the peer's answer: %v", err)
		}
	})
}

// A node that restarts finds its connections open, and must not break them.
func TestAConnectionOpenBeforeTheFilterStarted(t *testing.T) {
	out := func(nf *NetstackFilter) {
		if err := nf.EvaluateOutboundPacket(tcpSelf, 6000, tcpPeer, 22, ProtocolTCP, TCPAck); err != nil {
			t.Fatal(err)
		}
	}
	in := func(nf *NetstackFilter) error {
		return nf.EvaluateInboundPacket(tcpPeer, 22, tcpSelf, 6000, ProtocolTCP, TCPAck)
	}
	nf := NewNetstackFilter()
	nf.UpdatePolicy(tcpPolicy(onePort(22), nil))
	out(nf)
	if err := in(nf); err != nil {
		t.Errorf("it does not go on: %v", err)
	}

	nf = NewNetstackFilter()
	nf.UpdatePolicy(tcpPolicy(onePort(22), everyPort()))
	out(nf)
	nf.UpdatePolicy(tcpPolicy(onePort(22), nil))
	if in(nf) == nil {
		t.Error("the peer may have opened it, and its rule is gone")
	}

	nf = NewNetstackFilter()
	nf.strangers = time.Now().Add(-time.Second)
	nf.UpdatePolicy(tcpPolicy(onePort(22), nil))
	out(nf)
	if in(nf) == nil {
		t.Error("a connection nobody opened is let in long after the start")
	}
}

func BenchmarkOutboundTCP(b *testing.B) {
	nf := NewNetstackFilter()
	nf.UpdatePolicy(tcpPolicy(onePort(22), nil))
	for b.Loop() {
		_ = nf.EvaluateOutboundPacket(tcpSelf, 6000, tcpPeer, 22, ProtocolTCP, TCPAck)
	}
}
