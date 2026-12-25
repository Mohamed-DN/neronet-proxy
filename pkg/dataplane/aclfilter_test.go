package dataplane

import (
	"errors"
	"net"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
)

func policyAllowing(local, peer string, port uint16) *acl.CompiledPeerPolicy {
	rule := acl.CompiledFilterRule{
		AllowedPeerVIP: net.ParseIP(peer),
		Protocol:       acl.ProtocolTCP,
		PortRanges:     []acl.PortRange{{Start: port, End: port}},
		Action:         acl.ActionAccept,
	}
	return &acl.CompiledPeerPolicy{
		NodeID:        "node-under-test",
		OverlayIPv4:   net.ParseIP(local),
		InboundRules:  []acl.CompiledFilterRule{rule},
		OutboundRules: []acl.CompiledFilterRule{rule},
		Epoch:         1,
	}
}

func TestACLFilterAppliesTheLoadedPolicy(t *testing.T) {
	nf := acl.NewNetstackFilter()
	nf.UpdatePolicy(policyAllowing("100.64.0.1", "100.64.0.2", 9999))
	f := NewACLFilter(nf)

	allowed := Packet{Version: 4, Protocol: ProtoTCP, Src: mustAddr("100.64.0.1"), Dst: mustAddr("100.64.0.2"), SrcPort: 40000, DstPort: 9999}
	if err := f.Outbound(allowed); err != nil {
		t.Fatalf("a packet the policy accepts was rejected: %v", err)
	}

	wrongPort := allowed
	wrongPort.DstPort = 22
	if err := f.Outbound(wrongPort); err == nil {
		t.Fatal("a packet to a port no rule covers was accepted")
	}

	wrongPeer := allowed
	wrongPeer.Dst = mustAddr("100.64.0.9")
	if err := f.Outbound(wrongPeer); err == nil {
		t.Fatal("a packet to a peer no rule covers was accepted")
	}
}

func TestACLFilterDefaultDeniesWithNoPolicy(t *testing.T) {
	f := NewACLFilter(acl.NewNetstackFilter())

	p := Packet{Version: 4, Protocol: ProtoTCP, Src: mustAddr("100.64.0.2"), Dst: mustAddr("100.64.0.1"), SrcPort: 40000, DstPort: 9999}
	if err := f.Inbound(p); err == nil {
		t.Fatal("a node with no policy loaded accepted inbound traffic")
	}
	if err := f.Outbound(p); err == nil {
		t.Fatal("a node with no policy loaded accepted outbound traffic")
	}
}

func TestACLFilterInboundFollowsConntrack(t *testing.T) {
	nf := acl.NewNetstackFilter()
	nf.UpdatePolicy(policyAllowing("100.64.0.1", "100.64.0.2", 9999))
	f := NewACLFilter(nf)

	// The return traffic of an allowed outbound connection arrives on an ephemeral
	// port that no inbound rule names. Without the conntrack state recorded on the
	// way out, every answer would be dropped.
	out := Packet{Version: 4, Protocol: ProtoTCP, Src: mustAddr("100.64.0.1"), Dst: mustAddr("100.64.0.2"), SrcPort: 40000, DstPort: 9999}
	if err := f.Outbound(out); err != nil {
		t.Fatalf("outbound was rejected: %v", err)
	}

	back := Packet{Version: 4, Protocol: ProtoTCP, Src: mustAddr("100.64.0.2"), Dst: mustAddr("100.64.0.1"), SrcPort: 9999, DstPort: 40000}
	if err := f.Inbound(back); err != nil {
		t.Fatalf("the answer to an allowed connection was dropped: %v", err)
	}
}

func TestToACLProtocol(t *testing.T) {
	for proto, want := range map[uint8]acl.Protocol{
		ProtoTCP:    acl.ProtocolTCP,
		ProtoUDP:    acl.ProtocolUDP,
		ProtoICMPv4: acl.ProtocolICMP,
		ProtoICMPv6: acl.ProtocolICMP,
		132:         acl.ProtocolALL,
	} {
		if got := toACLProtocol(proto); got != want {
			t.Errorf("toACLProtocol(%d) = %s, want %s", proto, got, want)
		}
	}
}

// inboundOnly is the policy a one-way allow-list rule ("the phone may open port 9999
// on this node") compiles to on the node that serves: one inbound entry and nothing in
// the outbound rules, which therefore end in default deny for the phone.
func inboundOnly(local, peer string, port uint16, extraOut ...acl.CompiledFilterRule) *acl.CompiledPeerPolicy {
	p := policyAllowing(local, peer, port)
	p.OutboundRules = extraOut
	return p
}

var (
	phoneSYN   = Packet{Version: 4, Protocol: ProtoTCP, Src: mustAddr("100.64.0.2"), Dst: mustAddr("100.64.0.1"), SrcPort: 40000, DstPort: 9999, TCPFlags: acl.TCPSyn}
	nodeSYNACK = Packet{Version: 4, Protocol: ProtoTCP, Src: mustAddr("100.64.0.1"), Dst: mustAddr("100.64.0.2"), SrcPort: 9999, DstPort: 40000, TCPFlags: acl.TCPSyn | acl.TCPAck}
)

func TestACLFilterAnswersAFlowItsInboundRuleLetIn(t *testing.T) {
	nf := acl.NewNetstackFilter()
	nf.UpdatePolicy(inboundOnly("100.64.0.1", "100.64.0.2", 9999))
	f := NewACLFilter(nf)

	if err := f.Inbound(phoneSYN); err != nil {
		t.Fatalf("the phone's SYN to an allowed port was dropped: %v", err)
	}
	if err := f.Outbound(nodeSYNACK); err != nil {
		t.Fatalf("the node dropped its own answer to a flow its inbound rule let in: %v", err)
	}
}

func TestACLFilterAnswerNeedsTheExactReverseFlow(t *testing.T) {
	nf := acl.NewNetstackFilter()
	nf.UpdatePolicy(inboundOnly("100.64.0.1", "100.64.0.2", 9999))
	f := NewACLFilter(nf)

	// Nothing was let in yet: the node may not open anything towards the phone.
	if err := f.Outbound(nodeSYNACK); err == nil {
		t.Fatal("the node sent to the phone with no outbound rule and no flow to answer")
	}
	if err := f.Inbound(phoneSYN); err != nil {
		t.Fatalf("inbound was rejected: %v", err)
	}
	otherPort := nodeSYNACK
	otherPort.DstPort = 40001
	if err := f.Outbound(otherPort); err == nil {
		t.Fatal("a packet to another port of the phone passed as an answer")
	}
	otherSrc := nodeSYNACK
	otherSrc.SrcPort = 22
	if err := f.Outbound(otherSrc); err == nil {
		t.Fatal("a packet from another local port passed as an answer")
	}
}

// A DROP says whom the node may not open a connection to; the one it was allowed to accept is still answered.
func TestACLFilterOutboundDropStopsConnectionsNotAnswers(t *testing.T) {
	drop := acl.CompiledFilterRule{
		AllowedPeerVIP: net.ParseIP("100.64.0.2"),
		Protocol:       acl.ProtocolALL,
		PortRanges:     []acl.PortRange{{Start: 0, End: 65535}},
		Action:         acl.ActionDrop,
	}
	nf := acl.NewNetstackFilter()
	nf.UpdatePolicy(inboundOnly("100.64.0.1", "100.64.0.2", 9999, drop))
	f := NewACLFilter(nf)

	if err := f.Inbound(phoneSYN); err != nil {
		t.Fatalf("inbound was rejected: %v", err)
	}
	if err := f.Outbound(nodeSYNACK); err != nil {
		t.Fatalf("the answer was dropped: %v", err)
	}
	opening := nodeSYNACK
	for _, flags := range []acl.TCPFlags{acl.TCPSyn, acl.TCPSyn | acl.TCPFin, acl.TCPSyn | acl.TCPRst} {
		opening.TCPFlags = flags
		if err := f.Outbound(opening); !errors.Is(err, acl.ErrOutboundBlockedDrop) {
			t.Fatalf("the node opened a connection through a DROP (%#x): %v", flags, err)
		}
	}
	hidden := nodeSYNACK
	hidden.TCPFlags = 0
	if err := f.Outbound(hidden); !errors.Is(err, acl.ErrOutboundBlockedDrop) {
		t.Fatalf("a packet that hides its flags passed a DROP: %v", err)
	}
	nf.UpdatePolicy(inboundOnly("100.64.0.1", "100.64.0.3", 9999, drop))
	if err := f.Outbound(nodeSYNACK); !errors.Is(err, acl.ErrOutboundBlockedDrop) {
		t.Fatalf("the answer outlived the inbound rule: %v", err)
	}
}

func TestACLFilterDeletingOrDroppingTheRuleCutsTheOpenFlow(t *testing.T) {
	nf := acl.NewNetstackFilter()
	nf.UpdatePolicy(inboundOnly("100.64.0.1", "100.64.0.2", 9999))
	f := NewACLFilter(nf)
	if err := f.Inbound(phoneSYN); err != nil {
		t.Fatalf("inbound was rejected: %v", err)
	}
	if err := f.Outbound(nodeSYNACK); err != nil {
		t.Fatalf("answer was rejected: %v", err)
	}

	// The rule is deleted: the phone's next packet in the open flow is dropped, so
	// answering no longer reaches anything.
	deleted := inboundOnly("100.64.0.1", "100.64.0.2", 9999)
	deleted.InboundRules = nil
	nf.UpdatePolicy(deleted)
	if err := f.Inbound(phoneSYN); !errors.Is(err, acl.ErrInboundDefaultDeny) {
		t.Fatalf("the open flow survived the deletion of its rule: %v", err)
	}

	// A DROP written in front of the rule cuts it the same way.
	dropped := inboundOnly("100.64.0.1", "100.64.0.2", 9999)
	dropped.InboundRules = append([]acl.CompiledFilterRule{{
		AllowedPeerVIP: net.ParseIP("100.64.0.2"),
		Protocol:       acl.ProtocolTCP,
		PortRanges:     []acl.PortRange{{Start: 9999, End: 9999}},
		Action:         acl.ActionDrop,
	}}, dropped.InboundRules...)
	nf.UpdatePolicy(dropped)
	if err := f.Inbound(phoneSYN); !errors.Is(err, acl.ErrInboundBlockedDrop) {
		t.Fatalf("the open flow survived a DROP for it: %v", err)
	}
}

// A node that chose a mesh exit sends TCP and UDP to public addresses out and takes the replies in; the end-to-end
// scenario found its own filter dropping every such packet before the exit saw it.
func TestACLFilterExitRouteLetsInternetOutAndRepliesBack(t *testing.T) {
	nf := acl.NewNetstackFilter()
	nf.UpdatePolicy(policyAllowing("100.64.0.1", "100.64.0.2", 9999))
	f := NewACLFilter(nf)
	out := Packet{Version: 4, Protocol: ProtoTCP, Src: mustAddr("100.64.0.1"), Dst: mustAddr("198.51.100.80"), SrcPort: 40000, DstPort: 80}
	reply := Packet{Version: 4, Protocol: ProtoTCP, Src: mustAddr("198.51.100.80"), Dst: mustAddr("100.64.0.1"), SrcPort: 80, DstPort: 40000}

	if f.Outbound(out) == nil {
		t.Fatal("internet traffic left with no exit chosen")
	}
	if f.Inbound(reply) == nil {
		t.Fatal("an unsolicited packet from the internet came in with no exit chosen")
	}

	nf.SetExitRoute(true)
	if f.Inbound(reply) == nil {
		t.Fatal("a reply came in before anything was sent")
	}
	if err := f.Outbound(out); err != nil {
		t.Fatalf("internet traffic did not leave with an exit chosen: %v", err)
	}
	if err := f.Inbound(reply); err != nil {
		t.Fatalf("the reply to it was refused: %v", err)
	}
	stranger := reply
	stranger.Src = mustAddr("198.51.100.81")
	if f.Inbound(stranger) == nil {
		t.Fatal("a packet from an address the node never sent to came in")
	}
	otherPort := reply
	otherPort.SrcPort = 81
	if f.Inbound(otherPort) == nil {
		t.Fatal("a packet from another port of the same address came in")
	}

	// What is not internet stays under the policy, exit or not.
	for name, p := range map[string]Packet{
		"a private address":           {Version: 4, Protocol: ProtoTCP, Src: mustAddr("100.64.0.1"), Dst: mustAddr("10.99.88.77"), SrcPort: 40000, DstPort: 80},
		"the overlay":                 {Version: 4, Protocol: ProtoTCP, Src: mustAddr("100.64.0.1"), Dst: mustAddr("100.64.0.9"), SrcPort: 40000, DstPort: 80},
		"the metadata host":           {Version: 4, Protocol: ProtoTCP, Src: mustAddr("100.64.0.1"), Dst: mustAddr("169.254.169.254"), SrcPort: 40000, DstPort: 80},
		"ICMP":                        {Version: 4, Protocol: ProtoICMPv4, Src: mustAddr("100.64.0.1"), Dst: mustAddr("198.51.100.80")},
		"the exit's DNS, not port 53": {Version: 4, Protocol: ProtoUDP, Src: mustAddr("100.64.0.1"), Dst: ExitDNS, SrcPort: 40000, DstPort: 80},
	} {
		if f.Outbound(p) == nil {
			t.Errorf("%s was let out through the exit path", name)
		}
	}
	dns := Packet{Version: 4, Protocol: ProtoUDP, Src: mustAddr("100.64.0.1"), Dst: ExitDNS, SrcPort: 40001, DstPort: 53}
	if err := f.Outbound(dns); err != nil {
		t.Errorf("DNS to the exit was refused: %v", err)
	}
	dnsReply := Packet{Version: 4, Protocol: ProtoUDP, Src: ExitDNS, Dst: mustAddr("100.64.0.1"), SrcPort: 53, DstPort: 40001}
	if err := f.Inbound(dnsReply); err != nil {
		t.Errorf("the exit's DNS answer was refused: %v", err)
	}

	nf.SetExitRoute(false)
	if f.Outbound(out) == nil || f.Inbound(reply) == nil {
		t.Error("clearing the exit did not close the path")
	}
}

// The flow table of a node on an exit is bounded. When it is full of live flows a new flow is dropped; no live flow
// is ever evicted to make room, and a flow that is already in the table is refreshed, not refused.
func TestACLFilterExitFlowTableIsBounded(t *testing.T) {
	old := maxExitFlows
	maxExitFlows = 4
	defer func() { maxExitFlows = old }()

	nf := acl.NewNetstackFilter()
	nf.UpdatePolicy(policyAllowing("100.64.0.1", "100.64.0.2", 9999))
	nf.SetExitRoute(true)
	f := NewACLFilter(nf)
	clock := time.Unix(1_000_000, 0)
	f.now = func() time.Time { return clock }

	out := func(port uint16) Packet {
		return Packet{Version: 4, Protocol: ProtoTCP, Src: mustAddr("100.64.0.1"), Dst: mustAddr("198.51.100.80"), SrcPort: port, DstPort: 80}
	}
	reply := func(port uint16) Packet {
		return Packet{Version: 4, Protocol: ProtoTCP, Src: mustAddr("198.51.100.80"), Dst: mustAddr("100.64.0.1"), SrcPort: 80, DstPort: port}
	}
	for port := uint16(40000); port < 40004; port++ {
		if err := f.Outbound(out(port)); err != nil {
			t.Fatalf("flow %d was refused below the cap: %v", port, err)
		}
	}
	if err := f.Outbound(out(40004)); !errors.Is(err, ErrExitFlowTableFull) {
		t.Fatalf("a new flow into a full table of live flows was not refused: %v", err)
	}
	if f.Inbound(reply(40004)) == nil {
		t.Fatal("a reply to a refused flow came in")
	}
	for port := uint16(40000); port < 40004; port++ {
		if err := f.Inbound(reply(port)); err != nil {
			t.Fatalf("live flow %d was evicted: %v", port, err)
		}
	}
	if err := f.Outbound(out(40001)); err != nil {
		t.Fatalf("a packet of a flow already in the table was refused: %v", err)
	}
	if n := len(f.xflow); n != 4 {
		t.Fatalf("the table holds %d flows, want 4", n)
	}

	// Once the old flows have expired a sweep makes room.
	clock = clock.Add(exitFlowTTL + time.Second)
	if err := f.Outbound(out(40004)); err != nil {
		t.Fatalf("a new flow was refused after the old ones expired: %v", err)
	}
	if n := len(f.xflow); n != 1 {
		t.Fatalf("expired flows were not swept: %d in the table", n)
	}
}

func TestParsePacketRefusesATCPHeaderCutBeforeItsFlags(t *testing.T) {
	packet := func(proto, fragment0, fragment1 byte, payload int) []byte {
		head := []byte{0x45, 0, 0, byte(20 + payload), 0, 0, fragment0, fragment1, 64, proto, 0, 0, 100, 64, 0, 1, 100, 64, 0, 2}
		return append(head, make([]byte, payload)...)
	}
	for name, c := range map[string]struct {
		raw  []byte
		want bool
	}{
		"first part, 8 bytes":       {packet(ProtoTCP, 0x20, 0, 8), false},
		"second part, from byte 8":  {packet(ProtoTCP, 0, 1, 12), false},
		"first part, whole header":  {packet(ProtoTCP, 0x20, 0, 24), true},
		"later part, from byte 24":  {packet(ProtoTCP, 0, 3, 16), true},
		"first part of a datagram":  {packet(ProtoUDP, 0x20, 0, 8), true},
		"second part of a datagram": {packet(ProtoUDP, 0, 1, 8), true},
	} {
		if _, ok := ParsePacket(c.raw); ok != c.want {
			t.Errorf("%s: taken = %v, want %v", name, ok, c.want)
		}
	}
}

func TestParsePacketReadsTheTCPFlags(t *testing.T) {
	header := make([]byte, 20)
	header[13] = 0x12 | 0x40 // SYN, ACK and one that does not matter
	v4 := append([]byte{0x45, 0, 0, 40, 0, 0, 0, 0, 64, ProtoTCP, 0, 0, 100, 64, 0, 1, 100, 64, 0, 2}, header...)
	v6 := make([]byte, 40, 60)
	v6[0], v6[5], v6[6] = 0x60, 20, ProtoTCP
	v6 = append(v6, header...)
	for _, raw := range [][]byte{v4, v6} {
		at := len(raw) - 7
		for in, want := range map[byte]acl.TCPFlags{
			0x52: acl.TCPSyn | acl.TCPAck, 0x02: acl.TCPSyn, 0x11: acl.TCPFin | acl.TCPAck, 0x00: acl.TCPAck,
		} {
			raw[at] = in
			if p, ok := ParsePacket(raw); !ok || p.TCPFlags != want {
				t.Errorf("version %d, flags %#x: read as %#x, %v", raw[0]>>4, in, p.TCPFlags, ok)
			}
		}
		// Without the flags nobody can say what the packet is.
		short := append([]byte(nil), raw[:len(raw)-7]...)
		if short[0]>>4 == 4 {
			short[3] -= 7
		} else {
			short[5] -= 7
		}
		if p, ok := ParsePacket(short); !ok || p.TCPFlags != 0 {
			t.Errorf("version %d, no flags: read as %#x, %v", short[0]>>4, p.TCPFlags, ok)
		}
	}
}

// A connection on which only the other side speaks is in use: a push channel, a long download that is acknowledged late.
func TestACLFilterExitRepliesKeepTheFlow(t *testing.T) {
	nf := acl.NewNetstackFilter()
	nf.UpdatePolicy(policyAllowing("100.64.0.1", "100.64.0.2", 9999))
	nf.SetExitRoute(true)
	f := NewACLFilter(nf)
	clock := time.Unix(1_000_000, 0)
	f.now = func() time.Time { return clock }
	out := Packet{Version: 4, Protocol: ProtoUDP, Src: mustAddr("100.64.0.1"), Dst: mustAddr("198.51.100.80"), SrcPort: 40000, DstPort: 443}
	reply := Packet{Version: 4, Protocol: ProtoUDP, Src: mustAddr("198.51.100.80"), Dst: mustAddr("100.64.0.1"), SrcPort: 443, DstPort: 40000}
	if err := f.Outbound(out); err != nil {
		t.Fatal(err)
	}
	for i := range 4 {
		clock = clock.Add(exitFlowTTL * 3 / 4)
		if err := f.Inbound(reply); err != nil {
			t.Fatalf("reply %d was refused while the flow was in use: %v", i+1, err)
		}
	}
	clock = clock.Add(exitFlowTTL + time.Second)
	if f.Inbound(reply) == nil {
		t.Fatal("a reply came in after the flow had been quiet for its whole time")
	}
}
