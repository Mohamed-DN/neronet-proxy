package dataplane

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/netip"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/crypto"
)

func newTestDecoys(t *testing.T, ports ...uint16) *Decoys {
	t.Helper()
	d, err := NewDecoys()
	if err != nil {
		t.Fatal(err)
	}
	if err := d.SetPorts(ports); err != nil {
		t.Fatal(err)
	}
	return d
}

// touchWithin waits for the one touch there should be to look as it should.
func touchWithin(t *testing.T, d *Decoys, opened, spoke uint32) DecoyTouch {
	t.Helper()
	var got []DecoyTouch
	for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
		got = d.Take()
		d.PutBack(got)
		if len(got) == 1 && got[0].Opened == opened && got[0].Spoke == spoke {
			return got[0]
		}
	}
	t.Fatalf("touches: %+v, want opened %d and spoke %d", got, opened, spoke)
	return DecoyTouch{}
}

// TestADecoyTellsAKnockFromAConversation uses real tunnels and real TCP stacks, on both address families. The rules of
// the node with the decoy let nobody in: what an answer needs is the decoy alone.
func TestADecoyTellsAKnockFromAConversation(t *testing.T) {
	for name, a := range map[string]struct{ trap, visitor string }{"IPv4": {one4, two4}, "IPv6": {one6, two6}} {
		t.Run(name, func(t *testing.T) {
			closed := acl.NewNetstackFilter()
			closed.UpdatePolicy(&acl.CompiledPeerPolicy{OverlayIPv4: net.ParseIP(one4)})
			trap := newBothFamiliesNode(t, one4, one6, NewACLFilter(closed))
			visitor := newBothFamiliesNode(t, two4, two6, nil)
			knowEachOther(t, trap, visitor)
			decoys := newTestDecoys(t, 3389)
			trap.dev.SetDecoys(decoys)

			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			c, err := visitor.dev.DialContext(ctx, "tcp", net.JoinHostPort(a.trap, "3389"))
			if err != nil {
				t.Fatal(err)
			}
			defer c.Close()
			got := touchWithin(t, decoys, 1, 0)
			if got.Peer != mustAddr(a.visitor) || got.Port != 3389 || got.First.IsZero() || got.Last.Before(got.First) {
				t.Fatalf("%+v", got)
			}
			if _, err := c.Write([]byte("hello, is this the file server?")); err != nil {
				t.Fatal(err)
			}
			touchWithin(t, decoys, 1, 1)
			_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
			if _, err := c.Read(make([]byte, 1)); err == nil || errors.Is(err, context.DeadlineExceeded) || isTimeout(err) {
				t.Fatalf("the conversation was not ended: %v", err)
			}
			// The filter must not take the answers for a connection of this node's: that would let the visitor back in.
			if n := closed.ConntrackCount(); n != 0 {
				t.Fatalf("the filter remembers %d flows of a decoy", n)
			}

			// Another port of the node is as closed as before.
			quick, stop := context.WithTimeout(context.Background(), 1500*time.Millisecond)
			defer stop()
			if other, err := visitor.dev.DialContext(quick, "tcp", net.JoinHostPort(a.trap, "3390")); err == nil {
				other.Close()
				t.Fatal("a port that is no decoy answered")
			}
			touchWithin(t, decoys, 1, 1)

			// Taken away, the port is silent again.
			trap.dev.SetDecoys(nil)
			quick2, stop2 := context.WithTimeout(context.Background(), 1500*time.Millisecond)
			defer stop2()
			if gone, err := visitor.dev.DialContext(quick2, "tcp", net.JoinHostPort(a.trap, "3389")); err == nil {
				gone.Close()
				t.Fatal("a removed decoy answered")
			}
		})
	}
}

// TestADecoyLeavesOutWhoeverIsNoDevice: an exit carries the whole Internet, and what comes from there is not a device
// of the network that tried something.
func TestADecoyLeavesOutWhoeverIsNoDevice(t *testing.T) {
	trap := newBothFamiliesNode(t, one4, one6, nil)
	visitor := newBothFamiliesNode(t, two4, two6, nil)
	knowEachOther(t, trap, visitor)
	exit := visitor.peerEntry()
	exit.AllowedIPs = []netip.Prefix{netip.MustParsePrefix("0.0.0.0/0")}
	if err := trap.dev.SetPeers([]Peer{exit}); err != nil {
		t.Fatal(err)
	}
	decoys := newTestDecoys(t, 3389)
	trap.dev.SetDecoys(decoys)
	try := func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		// Without a decoy the port is refused by the node's own network stack, as any closed one.
		if c, err := visitor.dev.DialContext(ctx, "tcp", net.JoinHostPort(one4, "3389")); err == nil {
			_ = c.Close()
		} else if ctx.Err() != nil {
			t.Fatal("the packet did not arrive at all")
		}
	}
	try()
	if got := decoys.Take(); len(got) != 0 {
		t.Fatalf("reported: %+v", got)
	}
	knowEachOther(t, trap, visitor)
	try()
	touchWithin(t, decoys, 1, 0)
}

// newBothFamiliesNode is a node with an IPv4 and an IPv6 address, as every enrolled node has.
func newBothFamiliesNode(t *testing.T, v4, v6 string, filter PacketFilter) *testNode {
	t.Helper()
	keys, err := crypto.GenerateKeypair()
	if err != nil {
		t.Fatal(err)
	}
	dev, err := New(Config{
		Mode: ModeNetstack, PrivateKey: keys.PrivateKey, Filter: filter,
		Addresses: []netip.Prefix{netip.MustParsePrefix(v4 + "/10"), netip.MustParsePrefix(v6 + "/48")},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { dev.Close() })
	port, err := dev.ListenPort()
	if err != nil {
		t.Fatal(err)
	}
	return &testNode{keys: keys, dev: dev, addr: mustAddr(v4), port: port}
}

func knowEachOther(t *testing.T, a, b *testNode) {
	t.Helper()
	for _, x := range [][2]*testNode{{a, b}, {b, a}} {
		peer := x[1].peerEntry()
		peer.AllowedIPs = nil
		for _, own := range x[1].dev.Addresses() {
			peer.AllowedIPs = append(peer.AllowedIPs, netip.PrefixFrom(own.Addr(), own.Addr().BitLen()))
		}
		if err := x[0].dev.SetPeers([]Peer{peer}); err != nil {
			t.Fatal(err)
		}
	}
}

func isTimeout(err error) bool {
	var n net.Error
	return errors.As(err, &n) && n.Timeout()
}

// TestDecoysLeaveTheRestOfTheTrafficAlone carries data both ways through a node that has a decoy.
func TestDecoysLeaveTheRestOfTheTrafficAlone(t *testing.T) {
	a, b := pair(t, nil, nil)
	a.dev.SetDecoys(newTestDecoys(t, 445))
	ln, err := a.dev.Listen("tcp", net.JoinHostPort(a.dev.LocalAddr().String(), "9000"))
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
	c, err := b.dev.DialContext(ctx, "tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(20 * time.Second))
	sent := make([]byte, 1<<20)
	go func() { _, _ = c.Write(sent) }()
	if _, err := io.ReadFull(c, make([]byte, len(sent))); err != nil {
		t.Fatal(err)
	}
}

// tcp4 is a TCP packet from two4 to one4.
func tcp4(flags acl.TCPFlags, seq, ack uint32, data string) []byte {
	b := make([]byte, 40, 40+len(data))
	b[0], b[8], b[9] = 0x45, 64, ProtoTCP
	src, dst := mustAddr(two4).As4(), mustAddr(one4).As4()
	copy(b[12:], src[:])
	copy(b[16:], dst[:])
	binary.BigEndian.PutUint16(b[20:], 40000)
	binary.BigEndian.PutUint16(b[22:], 445)
	binary.BigEndian.PutUint32(b[24:], seq)
	binary.BigEndian.PutUint32(b[28:], ack)
	b[32], b[33] = 5<<4, uint8(flags)
	b = append(b, data...)
	binary.BigEndian.PutUint16(b[2:], uint16(len(b)))
	return b
}

func TestDataCountsOnlyAfterTheHandshake(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	d := newTestDecoys(t, 445)
	d.now = func() time.Time { return now }
	handle := func(raw []byte) []byte {
		pkt, ok := ParsePacket(raw)
		if !ok {
			t.Fatal("not a packet")
		}
		return d.handle(raw, pkt)
	}
	spoke := func() (n uint32) {
		for _, x := range d.Take() {
			n += x.Spoke
		}
		return n
	}
	answer := handle(tcp4(acl.TCPSyn, 100, 0, ""))
	pkt, ok := ParsePacket(answer)
	if !ok || pkt.TCPFlags != acl.TCPSyn|acl.TCPAck || pkt.SrcPort != 445 || pkt.DstPort != 40000 || pkt.Dst != mustAddr(two4) {
		t.Fatalf("answer %v %+v", answer, pkt)
	}
	if binary.BigEndian.Uint32(answer[28:]) != 101 {
		t.Fatal("the answer does not acknowledge the attempt")
	}
	isn := binary.BigEndian.Uint32(answer[24:])
	spoke()

	for name, raw := range map[string][]byte{
		"a guess at the answer":        tcp4(acl.TCPAck, 101, isn+2, "x"),
		"the handshake without data":   tcp4(acl.TCPAck, 101, isn+1, ""),
		"later data of the connection": tcp4(acl.TCPAck, 150, isn+1, "x"),
		"a reset":                      tcp4(acl.TCPRst|acl.TCPAck, 101, isn+1, "x"),
		"an answer nobody asked for":   tcp4(acl.TCPSyn|acl.TCPAck, 101, isn+1, ""),
	} {
		if r := handle(raw); r != nil || spoke() != 0 {
			t.Errorf("%s: answered %v or counted", name, r)
		}
	}
	good := tcp4(acl.TCPAck, 101, isn+1, "GET /")
	now = now.Add(decoyCookieLife)
	reset, ok := ParsePacket(handle(good))
	if !ok || reset.TCPFlags != acl.TCPRst|acl.TCPAck || spoke() != 1 {
		t.Fatal("data after the handshake did not count once and end the connection")
	}
	now = now.Add(2 * decoyCookieLife)
	if handle(good) != nil || spoke() != 0 {
		t.Fatal("an old answer still counts")
	}
}

func TestDecoyTouchesAreMergedAndBounded(t *testing.T) {
	d := newTestDecoys(t, 445)
	first, last := time.Unix(100, 0), time.Unix(900, 0)
	peer := mustAddr(two4)
	d.PutBack([]DecoyTouch{{Peer: peer, Port: 445, Opened: 1, First: last, Last: last}})
	d.PutBack([]DecoyTouch{{Peer: peer, Port: 445, Opened: 2, Spoke: 1, First: first, Last: first}})
	got := d.Take()
	if len(got) != 1 || got[0].Opened != 3 || got[0].Spoke != 1 || !got[0].First.Equal(first) || !got[0].Last.Equal(last) {
		t.Fatalf("%+v", got)
	}
	addr := netip.MustParseAddr("100.64.0.0")
	for range 3 * maxDecoyTouches {
		addr = addr.Next()
		d.PutBack([]DecoyTouch{{Peer: addr, Port: 445, Opened: 1}})
	}
	if n := len(d.Take()); n != maxDecoyTouches {
		t.Fatalf("%d touches kept", n)
	}
	if d.SetPorts(make([]uint16, 40)) != nil {
		t.Fatal("the same port twice is one decoy")
	}
	many := make([]uint16, MaxDecoys+1)
	for i := range many {
		many[i] = uint16(i + 1)
	}
	if d.SetPorts(many) == nil {
		t.Fatal("more decoys than allowed")
	}
}
