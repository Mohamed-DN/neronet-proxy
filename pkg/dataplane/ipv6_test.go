package dataplane

import (
	"context"
	"encoding/binary"
	"io"
	"net/netip"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
)

const (
	one6, two6, other6 = "fd7a:115c:a1e0::1", "fd7a:115c:a1e0::2", "fd7a:115c:a1e0::9"
	one4, two4         = "100.64.0.1", "100.64.0.2"
)

func pairs() map[netip.Addr]netip.Addr {
	return map[netip.Addr]netip.Addr{mustAddr(one6): mustAddr(one4), mustAddr(two6): mustAddr(two4)}
}

// ipv6With is an IPv6 packet whose headers after the first are the given bytes.
func ipv6With(next uint8, payload ...byte) []byte {
	b := make([]byte, ipv6HeaderLen, ipv6HeaderLen+len(payload))
	b[0], b[6], b[7] = 6<<4, next, 64
	binary.BigEndian.PutUint16(b[4:6], uint16(len(payload)))
	src, dst := mustAddr(two6).As16(), mustAddr(one6).As16()
	copy(b[8:24], src[:])
	copy(b[24:40], dst[:])
	return append(b, payload...)
}

func TestParsePacketGoesThroughIPv6ExtensionHeaders(t *testing.T) {
	udp := []byte{0x04, 0xd2, 0x16, 0x2e, 0, 8, 0, 0} // 1234 to 5678
	options := func(next uint8) []byte { return []byte{next, 0, 1, 4, 0, 0, 0, 0} }
	const more = 1 // another fragment follows
	fragment := func(next uint8, offset, flags uint16) []byte {
		return []byte{next, 0, byte(offset << 3 >> 8), byte(offset<<3 | flags), 0, 0, 0, 1}
	}
	join := func(parts ...[]byte) (out []byte) {
		for _, p := range parts {
			out = append(out, p...)
		}
		return out
	}
	for name, c := range map[string]struct {
		raw      []byte
		ok, late bool
	}{
		"none":                              {ipv6With(ProtoUDP, udp...), true, false},
		"hop-by-hop then destination":       {ipv6With(ipv6HopByHop, join(options(ipv6Destination), options(ProtoUDP), udp)...), true, false},
		"first fragment":                    {ipv6With(ipv6Fragment, join(fragment(ProtoUDP, 0, more), udp)...), true, false},
		"later fragment":                    {ipv6With(ipv6Fragment, join(fragment(ProtoUDP, 9, 0), udp)...), true, true},
		"first fragment without ports":      {ipv6With(ipv6Fragment, join(fragment(ProtoUDP, 0, more), udp[:2])...), false, false},
		"the only fragment":                 {ipv6With(ipv6Fragment, join(fragment(ProtoUDP, 0, 0), udp)...), true, false},
		"first fragment without TCP flags":  {ipv6With(ipv6Fragment, join(fragment(ProtoTCP, 0, more), udp)...), false, false},
		"options cut short":                 {ipv6With(ipv6Destination, ProtoUDP, 200, 1, 4, 0, 0, 0, 0), false, false},
		"only the options' first bytes":     {ipv6With(ipv6Destination, ProtoUDP, 0), false, false},
		"hop-by-hop not first":              {ipv6With(ipv6Destination, join(options(ipv6HopByHop), options(ProtoUDP), udp)...), false, false},
		"routing":                           {ipv6With(ipv6Routing, join(options(ProtoUDP), udp)...), false, false},
		"authentication":                    {ipv6With(ipv6AuthHeader, join(options(ProtoUDP), udp)...), false, false},
		"longer than any sender's":          {ipv6With(ipv6Destination, join(options(60), options(60), options(60), options(60), options(ProtoUDP), udp)...), false, false},
		"fragment inside a cut short chain": {ipv6With(ipv6Fragment, ProtoUDP, 0, 0), false, false},
	} {
		pkt, ok := ParsePacket(c.raw)
		switch {
		case ok != c.ok:
			t.Errorf("%s: accepted = %v", name, ok)
		case ok && (pkt.Protocol != ProtoUDP || pkt.Fragment != c.late):
			t.Errorf("%s: %+v", name, pkt)
		case ok && !c.late && (pkt.SrcPort != 1234 || pkt.DstPort != 5678):
			t.Errorf("%s: ports %d and %d", name, pkt.SrcPort, pkt.DstPort)
		}
	}
}

func TestARuleCoversBothAddressesOfADevice(t *testing.T) {
	nf := acl.NewNetstackFilter()
	nf.UpdatePolicy(inboundOnly(one4, two4, 9999))
	f := NewACLFilter(nf)
	in := Packet{Version: 6, Protocol: ProtoTCP, Src: mustAddr(two6), Dst: mustAddr(one6), SrcPort: 40000, DstPort: 9999}
	answer := Packet{Version: 6, Protocol: ProtoTCP, Src: mustAddr(one6), Dst: mustAddr(two6), SrcPort: 9999, DstPort: 40000}
	if f.Inbound(in) == nil {
		t.Fatal("a packet from an IPv6 address nobody vouched for was let in")
	}
	nf.SetIPv6(pairs())
	if f.Outbound(answer) == nil {
		t.Fatal("an answer to nothing was let out")
	}
	if err := f.Inbound(in); err != nil {
		t.Fatal(err)
	}
	if err := f.Outbound(answer); err != nil {
		t.Fatal(err)
	}
	for name, change := range map[string]func(*Packet){
		"another port":                      func(p *Packet) { p.DstPort = 22 },
		"another device":                    func(p *Packet) { p.Src = mustAddr(other6) },
		"an address that is not the node's": func(p *Packet) { p.Dst = mustAddr(other6) },
		"another device's address":          func(p *Packet) { p.Dst = mustAddr(two6) },
	} {
		p := in
		change(&p)
		if f.Inbound(p) == nil {
			t.Errorf("%s: let in", name)
		}
	}
	// The peer leaves the network map: the open flow ends with it.
	nf.SetIPv6(nil)
	if f.Inbound(in) == nil || f.Outbound(answer) == nil {
		t.Fatal("the flow outlived the peer's address")
	}
}

// TestTCPOverIPv6CrossesTheTunnelUnderTheRules runs a TCP conversation between two nodes whose rules name IPv4 only.
func TestTCPOverIPv6CrossesTheTunnelUnderTheRules(t *testing.T) {
	filter := func(policy *acl.CompiledPeerPolicy) PacketFilter {
		nf := acl.NewNetstackFilter()
		nf.SetIPv6(pairs())
		nf.UpdatePolicy(policy)
		return NewACLFilter(nf)
	}
	server := newTestNode(t, one6+"/48", filter(inboundOnly(one4, two4, 9999)))
	client := newTestNode(t, two6+"/48", filter(policyAllowing(two4, one4, 9999)))
	if err := server.dev.SetPeers([]Peer{client.peerEntry()}); err != nil {
		t.Fatal(err)
	}
	if err := client.dev.SetPeers([]Peer{server.peerEntry()}); err != nil {
		t.Fatal(err)
	}
	ln, err := server.dev.Listen("tcp", "["+one6+"]:9999")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		c, err := ln.Accept()
		if err == nil {
			_, _ = io.Copy(c, c)
			_ = c.Close()
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	c, err := client.dev.DialContext(ctx, "tcp", "["+one6+"]:9999")
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if _, err := c.Write([]byte("six")); err != nil {
		t.Fatal(err)
	}
	_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
	got := make([]byte, 3)
	if _, err := io.ReadFull(c, got); err != nil || string(got) != "six" {
		t.Fatal(string(got), err)
	}
}
