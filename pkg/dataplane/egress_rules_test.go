package dataplane

import (
	"net/netip"
	"testing"
	"time"
)

func TestAReplyFromTheInternetNeedsARuleThatStillAllowsTheFlow(t *testing.T) {
	ct, now := newEgressConntrack(), time.Now()
	out := pkt(ProtoTCP, "198.51.100.7", 443)
	reply := Packet{Protocol: ProtoTCP, Src: out.Dst, Dst: out.Src, SrcPort: out.DstPort, DstPort: out.SrcPort}
	client := &EgressClient{Via: EgressMesh}
	ct.record(out, now)
	if !client.answers(reply, ct, now) {
		t.Fatal("the reply to an open flow was refused")
	}
	client = &EgressClient{Via: EgressMesh, Rules: []InternetRule{{Prefix: netip.MustParsePrefix("0.0.0.0/0"), PortHi: 65535}}}
	if client.answers(reply, ct, now) {
		t.Fatal("the flow outlives the rule")
	}
}
