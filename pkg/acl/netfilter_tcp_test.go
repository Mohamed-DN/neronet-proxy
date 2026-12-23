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
		for _, flags := range []TCPFlags{TCPSyn, TCPAck} {
			if err := nf.EvaluateInboundPacket(tcpPeer, 6000, tcpSelf, 22, ProtocolTCP, flags); err != nil {
				t.Fatal(err)
			}
		}
		time.Sleep(silence)
		if !nf.IsAnswer(tcpSelf, 22, tcpPeer, 6000, ProtocolTCP) {
			t.Error("the server cannot speak to a quiet client")
		}
	})
	t.Run("this node is the client", func(t *testing.T) {
		nf := quietFilter()
		nf.UpdatePolicy(tcpPolicy(onePort(22), nil))
		for _, flags := range []TCPFlags{TCPSyn, TCPAck} {
			if err := nf.EvaluateOutboundPacket(tcpSelf, 6000, tcpPeer, 22, ProtocolTCP, flags); err != nil {
				t.Fatal(err)
			}
		}
		time.Sleep(silence)
		if err := nf.EvaluateInboundPacket(tcpPeer, 22, tcpSelf, 6000, ProtocolTCP, TCPAck); err != nil {
			t.Errorf("the quiet client does not hear the server: %v", err)
		}
	})
	t.Run("not one that nobody answered", func(t *testing.T) {
		nf := quietFilter()
		nf.UpdatePolicy(tcpPolicy(onePort(22), nil))
		if err := nf.EvaluateOutboundPacket(tcpSelf, 6000, tcpPeer, 22, ProtocolTCP, TCPSyn); err != nil {
			t.Fatal(err)
		}
		if nf.conntrack.lasting.Len() != 0 {
			t.Error("an attempt is remembered for hours")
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
	t.Run("not after the peer ended it", func(t *testing.T) {
		for _, end := range []TCPFlags{TCPFin | TCPAck, TCPRst} {
			nf := NewNetstackFilter()
			nf.UpdatePolicy(tcpPolicy(onePort(22), nil))
			for _, flags := range []TCPFlags{TCPSyn, TCPAck} {
				if err := nf.EvaluateOutboundPacket(tcpSelf, 6000, tcpPeer, 22, ProtocolTCP, flags); err != nil {
					t.Fatal(err)
				}
			}
			if err := nf.EvaluateInboundPacket(tcpPeer, 22, tcpSelf, 6000, ProtocolTCP, end); err != nil {
				t.Fatal(err)
			}
			// The last acknowledgement does not open it again.
			if err := nf.EvaluateOutboundPacket(tcpSelf, 6000, tcpPeer, 22, ProtocolTCP, TCPAck); err != nil {
				t.Fatal(err)
			}
			if nf.conntrack.lasting.Len() != 0 || nf.conntrack.brief.Len() != 1 {
				t.Errorf("%#x: a connection that is over is remembered for hours", end)
			}
		}
	})
	t.Run("the peer cannot keep the way back open", func(t *testing.T) {
		for _, flags := range []TCPFlags{TCPRst, TCPFin | TCPAck, TCPSyn | TCPAck, TCPSyn | TCPAck | TCPFin, TCPSyn | TCPAck | TCPRst} {
			nf := NewNetstackFilter()
			nf.conntrackTTL = 60 * time.Millisecond
			nf.UpdatePolicy(tcpPolicy(onePort(22), nil))
			if err := nf.EvaluateOutboundPacket(tcpSelf, 6000, tcpPeer, 22, ProtocolTCP, TCPSyn); err != nil {
				t.Fatal(err)
			}
			open := true
			for range 10 {
				time.Sleep(20 * time.Millisecond)
				open = open && nf.EvaluateInboundPacket(tcpPeer, 22, tcpSelf, 6000, ProtocolTCP, flags) == nil
			}
			if open {
				t.Errorf("%#x: it stays open as long as the peer sends", flags)
			}
		}
	})
	t.Run("not one this node answered and ended", func(t *testing.T) {
		nf := NewNetstackFilter()
		nf.strangers = time.Now()
		nf.UpdatePolicy(tcpPolicy(nil, onePort(22)))
		for _, flags := range []TCPFlags{TCPSyn, TCPAck} {
			if err := nf.EvaluateInboundPacket(tcpPeer, 6000, tcpSelf, 22, ProtocolTCP, flags); err != nil {
				t.Fatal(err)
			}
		}
		if !nf.IsAnswerPacket(tcpSelf, 22, tcpPeer, 6000, ProtocolTCP, TCPRst) || nf.answers.lasting.Len() != 0 {
			t.Error("a connection that is over is remembered for hours")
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
	t.Run("also when the peer pretends to end it and waits", func(t *testing.T) {
		for _, flags := range []TCPFlags{TCPRst, TCPFin | TCPAck, TCPSyn, 0} {
			nf := open()
			if err := in(nf, flags); err != nil {
				t.Fatal(err)
			}
			nf.UpdatePolicy(tcpPolicy(everyPort(), nil))
			time.Sleep(silence)
			_ = out(nf, TCPAck)
			if in(nf, TCPAck) == nil {
				t.Errorf("%#x: the peer's connection became this node's", flags)
			}
		}
	})
	t.Run("also when it had to make room", func(t *testing.T) {
		nf := open()
		nf.answers = newFlows(2)
		for _, port := range []uint16{6000, 6001} {
			if err := nf.EvaluateInboundPacket(tcpPeer, port, tcpSelf, 22, ProtocolTCP, TCPAck); err != nil {
				t.Fatal(err)
			}
		}
		nf.UpdatePolicy(tcpPolicy(everyPort(), nil))
		_ = out(nf, TCPAck)
		if in(nf, TCPAck) == nil {
			t.Error("the peer's connection became this node's")
		}
	})
	t.Run("a first packet from the peer is judged by the rules", func(t *testing.T) {
		nf := NewNetstackFilter()
		nf.UpdatePolicy(tcpPolicy(everyPort(), nil))
		for _, flags := range []TCPFlags{TCPSyn, TCPAck} {
			if err := out(nf, flags); err != nil {
				t.Fatal(err)
			}
		}
		for _, flags := range []TCPFlags{TCPSyn, TCPSyn | TCPFin, TCPSyn | TCPRst} {
			if in(nf, flags) == nil {
				t.Errorf("%#x: the peer opened a connection to a port this node used", flags)
			}
		}
		if err := in(nf, TCPAck); err != nil {
			t.Errorf("the node's own connection: %v", err)
		}
	})
	t.Run("this node's stays its own", func(t *testing.T) {
		nf := NewNetstackFilter()
		nf.UpdatePolicy(tcpPolicy(everyPort(), everyPort()))
		for _, flags := range []TCPFlags{TCPSyn, TCPAck} {
			if err := out(nf, flags); err != nil {
				t.Fatal(err)
			}
		}
		nf.UpdatePolicy(tcpPolicy(nil, everyPort()))
		for _, flags := range []TCPFlags{TCPAck, TCPFin | TCPAck, TCPAck} {
			if err := in(nf, flags); err != nil {
				t.Fatal(err)
			}
		}
		if nf.IsAnswerPacket(tcpSelf, 22, tcpPeer, 6000, ProtocolTCP, TCPAck) {
			t.Error("the connection outlived the rule that let this node open it")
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

// The peer sent its question, the answer is still here and the node restarts: the peer waits and sends nothing more.
func TestAnAnswerOwedFromBeforeTheFilterStarted(t *testing.T) {
	const port, peerPort = 445, 6000
	answer := func(nf *NetstackFilter, flags TCPFlags) bool {
		return nf.IsAnswerPacket(tcpSelf, port, tcpPeer, peerPort, ProtocolTCP, flags)
	}
	started := func(outbound, inbound []CompiledFilterRule) *NetstackFilter {
		nf := NewNetstackFilter()
		nf.UpdatePolicy(tcpPolicy(outbound, inbound))
		return nf
	}

	for _, flags := range []TCPFlags{TCPAck, TCPFin | TCPAck, TCPRst} {
		nf := started(nil, onePort(port))
		if !answer(nf, flags) {
			t.Errorf("%#x: the peer never gets its answer", flags)
		}
		nf.UpdatePolicy(tcpPolicy(nil, nil))
		if answer(nf, flags) {
			t.Errorf("%#x: the answers outlive the rule that let the peer in", flags)
		}
	}

	if nf := started(nil, onePort(port)); answer(nf, TCPSyn) || answer(nf, TCPSyn|TCPAck) || answer(nf, 0) {
		t.Error("a packet that opens a connection, or does not show what it is, was taken for an answer")
	}
	if answer(started(nil, onePort(port+1)), TCPAck) {
		t.Error("an answer from a port the peer may not open")
	}
	if answer(started(nil, []CompiledFilterRule{reachRule("100.64.0.2", ProtocolTCP, port, port, ActionDrop)}), TCPAck) {
		t.Error("an answer from a port that is closed to the peer")
	}
	if answer(NewNetstackFilter(), TCPAck) {
		t.Error("an answer without any policy")
	}
	if nf := started(nil, everyPort()); nf.IsAnswerPacket(tcpSelf, port, tcpPeer, peerPort, ProtocolUDP, TCPAck) {
		t.Error("UDP has no connection that could have been open")
	}
	if nf := started(nil, everyPort()); nf.IsAnswerPacket(net.ParseIP("fd00::9"), port, tcpPeer, peerPort, ProtocolTCP, TCPAck) {
		t.Error("an answer from an address that is not this node's")
	}

	nf := started(nil, onePort(port))
	nf.strangers = time.Now()
	if answer(nf, TCPAck) {
		t.Error("a connection nobody opened is answered long after the start")
	}

	// This node opened it after the start, so it is not the peer's.
	nf = started(onePort(peerPort), everyPort())
	for _, flags := range []TCPFlags{TCPSyn, TCPAck} {
		if err := nf.EvaluateOutboundPacket(tcpSelf, port, tcpPeer, peerPort, ProtocolTCP, flags); err != nil {
			t.Fatal(err)
		}
	}
	nf.UpdatePolicy(tcpPolicy(nil, everyPort()))
	if answer(nf, TCPAck) {
		t.Error("this node's own connection outlived its rule")
	}
}

func BenchmarkOutboundTCP(b *testing.B) {
	nf := NewNetstackFilter()
	nf.UpdatePolicy(tcpPolicy(onePort(22), nil))
	for b.Loop() {
		_ = nf.EvaluateOutboundPacket(tcpSelf, 6000, tcpPeer, 22, ProtocolTCP, TCPAck)
	}
}
