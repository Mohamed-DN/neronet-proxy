package dataplane

import (
	"bytes"
	"context"
	"errors"
	"net/netip"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
)

// pinged stands in for the things of a home: those in answers reply, and every question is noted.
type pinged struct {
	asked   chan netip.Addr
	answers map[string]bool
	off     atomic.Bool
	// during is called while a question waits.
	during atomic.Pointer[func()]
}

func newPinged(node *testNode, answers ...string) *pinged {
	p := &pinged{asked: make(chan netip.Addr, 64), answers: map[string]bool{}}
	for _, a := range answers {
		p.answers[a] = true
	}
	h := node.dev.filter.homePings()
	h.mu.Lock() // begin takes it too, so the race detector sees the order
	defer h.mu.Unlock()
	h.ask = func(ctx context.Context, to netip.Addr, _ uint16, _ []byte) error {
		p.asked <- to
		if f := p.during.Load(); f != nil {
			(*f)()
		}
		if p.answers[to.String()] && !p.off.Load() {
			return nil
		}
		<-ctx.Done()
		return ctx.Err()
	}
	return p
}

func (p *pinged) was() (all []string) {
	for len(p.asked) > 0 {
		all = append(all, (<-p.asked).String())
	}
	return all
}

func pings(d *Device, address string, within time.Duration) bool {
	for end := time.Now().Add(within); time.Now().Before(end); {
		ctx, stop := context.WithTimeout(context.Background(), min(within, 2*time.Second))
		_, err := d.Ping(ctx, netip.MustParseAddr(address))
		stop()
		if err == nil {
			return true
		}
	}
	return false
}

// A phone pings what it may use in the home behind its gateway and in one behind another device. Nothing else is asked.
func TestAPhonePingsAThingOfAWholeHome(t *testing.T) {
	g := newTestNode(t, gwAddr+"/10", nil)
	n := newTestNode(t, meshAddr+"/10", nil)
	d := newTestNode(t, deviceAddr+"/10", nil)
	through := g.peerEntry()
	through.AllowedIPs, through.PresharedKey = []netip.Prefix{netip.MustParsePrefix("100.64.0.0/10")}, testPSK
	if err := d.dev.SetPeers([]Peer{through}); err != nil {
		t.Fatal(err)
	}
	phone, real := netip.MustParseAddr(deviceAddr), netip.MustParsePrefix("192.168.7.0/24")
	near, far := netip.MustParsePrefix("100.112.7.0/24"), netip.MustParsePrefix("100.113.7.0/24")
	rulesOf := func(home netip.Prefix) []InternetRule {
		at := func(last byte) netip.Prefix {
			a := home.Addr().As4()
			a[3] = last
			return netip.PrefixFrom(netip.AddrFrom4(a), 32)
		}
		return []InternetRule{
			{Prefix: at(1), PortHi: 65535},                                 // closed altogether
			{Prefix: at(61), Proto: ProtoTCP, PortLo: 80, PortHi: 80},      // one port of it
			{Prefix: at(62), Proto: ProtoTCP, PortHi: 65535, Accept: true}, // only TCP ...
			{Prefix: at(62), PortHi: 65535},                                // ... and nothing else
		}
	}
	table := func(home netip.Prefix, clients map[netip.Addr][]InternetRule) *LANTable {
		return &LANTable{Homes: []LANHome{{Mapped: home, Real: real, Clients: clients}},
			Refused: func(a netip.Addr) bool { return a == netip.MustParseAddr("192.168.7.10") }}
	}
	back := g.peerEntry()
	back.AllowedIPs = append(back.AllowedIPs, prefix32(deviceAddr))
	there := n.peerEntry()
	there.AllowedIPs = append(there.AllowedIPs, far)
	if err := errors.Join(n.dev.SetPeers([]Peer{back}), g.dev.SetPeers([]Peer{deviceAtGateway(d), there}),
		n.dev.SetLAN(table(far, map[netip.Addr][]InternetRule{phone: rulesOf(far)}))); err != nil {
		t.Fatal(err)
	}
	gateway := table(near, map[netip.Addr][]InternetRule{phone: rulesOf(near)})
	gateway.Devices = map[netip.Addr][]LANAccess{phone: {{Mapped: far, Rules: rulesOf(far)}}}
	if err := g.dev.SetLAN(gateway); err != nil {
		t.Fatal(err)
	}
	all := []string{"192.168.7.1", "192.168.7.10", "192.168.7.60", "192.168.7.61", "192.168.7.62"}
	for home, h := range map[string]*pinged{"100.112.7.": newPinged(g, all...), "100.113.7.": newPinged(n, all...)} {
		for _, last := range []string{"60", "61"} {
			if !pings(d.dev, home+last, 12*time.Second) {
				t.Errorf("%s%s does not answer", home, last)
			}
			if was := h.was(); len(was) == 0 || was[len(was)-1] != "192.168.7."+last {
				t.Errorf("%s%s: asked %v", home, last, was)
			}
		}
		for what, last := range map[string]string{"closed by a rule": "1", "open for TCP alone": "62", "the computer that carries the home": "10"} {
			if pings(d.dev, home+last, time.Second) {
				t.Errorf("%s: %s%s answers", what, home, last)
			}
			if was := h.was(); len(was) != 0 {
				t.Errorf("%s: asked %v", what, was)
			}
		}
		if h.off.Store(true); pings(d.dev, home+"60", time.Second) {
			t.Errorf("%s60 is off at home and answers", home)
		}
	}
	// Somebody from home who was never asked says nothing to the phone.
	answer := echoAnswerTo(Packet{Src: phone, Dst: netip.MustParseAddr("100.113.7.77")}, buildICMPEcho(icmpEchoRequest, 7, 1, []byte("x")))
	p, _ := ParsePacket(answer)
	if p.Echo != echoAnswer || gateway.answers(accessTo(gateway.Devices[phone], p.Src), p) == nil {
		t.Errorf("an answer to nobody's ping was let in: %+v", p)
	}
	if p.Echo = echoAsk; gateway.answers(accessTo(gateway.Devices[phone], p.Src), p) == nil {
		t.Error("something at home pinged the phone")
	}
}

// A phone pings a service at its address in the mesh and at the one it has at home, if it may open anything there and this
// node leads to it. An access that ends while the thing is asked brings no answer.
func TestAPhonePingsTheThingBehindAService(t *testing.T) {
	open := devicePolicy(deviceAddr, []acl.CompiledFilterRule{rule(gwAddr, acl.ProtocolTCP, 4451, acl.ActionAccept)}, nil)
	tr := newTriangle(t, open, true)
	phoneAtHomeAddress(t, tr, "192.168.7.63", "192.168.7.64")
	tr.g.dev.SetServices(services(t, homeService(homeAt+":445", serviceAt+":445", gwAddr+":4451"),
		homeService("192.168.7.63:445", "100.127.0.9:445", gwAddr+":4453"),
		homeService("192.168.7.64:445", "100.127.0.10:445", meshAddr+":4451"))(gwAddr))
	h := newPinged(tr.g, homeAt, "192.168.7.63", "192.168.7.64")
	if pings(tr.d.dev, homeAt, time.Second) {
		t.Error("a node that was not told what it may ping did")
	}
	tr.g.dev.SetHomePings(func(at netip.AddrPort) bool { return at.Port() == 445 })
	for _, a := range []string{serviceAt, homeAt} {
		if !pings(tr.d.dev, a, 12*time.Second) {
			t.Errorf("%s does not answer", a)
		}
		if was := h.was(); len(was) == 0 || was[0] != homeAt {
			t.Errorf("%s: asked %v", a, was)
		}
	}
	for what, a := range map[string]string{"not open to the phone": "192.168.7.63", "the same by its address": "100.127.0.9",
		"another device leads there": "192.168.7.64"} {
		if pings(tr.d.dev, a, time.Second) {
			t.Errorf("%s: %s answers", what, a)
		}
	}
	if was := h.was(); len(was) != 0 {
		t.Errorf("asked %v", was)
	}
	closed := func() { tr.dFilter.UpdatePolicy(devicePolicy(deviceAddr, nil, nil)) }
	h.during.Store(&closed)
	if pings(tr.d.dev, homeAt, time.Second) {
		t.Error("an access that ended meanwhile still brought an answer")
	}
}

func TestOneDeviceCannotHoldAllPings(t *testing.T) {
	wait, out := make(chan struct{}), make(chan []byte, maxHomePings)
	h := newHomePings(func(b []byte) bool { out <- b; return true })
	h.ask = func(context.Context, netip.Addr, uint16, []byte) error { <-wait; return nil }
	message := []byte("the same bytes, an odd number")
	yes := func() bool { return true }
	for device := range 3 {
		for range maxHomePingsFrom + 3 {
			p := Packet{Src: netip.AddrFrom4([4]byte{100, 64, 0, byte(50 + device)}), Dst: netip.MustParseAddr("100.112.7.60")}
			ask := echoAnswerTo(Packet{Src: p.Dst, Dst: p.Src}, buildICMPEcho(icmpEchoRequest, 9, 5, message))
			ask[ipv4MinHeaderLen] = icmpEchoRequest
			h.pass(ask, p, netip.MustParseAddr("192.168.7.60"), yes)
		}
	}
	close(wait)
	for range 3 * maxHomePingsFrom {
		b := <-out
		p, ok := ParsePacket(b)
		if !ok || p.Echo != echoAnswer || p.Src.String() != "100.112.7.60" || onesComplementChecksum(b[:ipv4MinHeaderLen]) != 0 || onesComplementChecksum(b[ipv4MinHeaderLen:]) != 0 {
			t.Fatalf("%v, %v: % x", p, ok, b)
		}
		if !bytes.Equal(b[ipv4MinHeaderLen+echoHeaderLen:], message) || !bytes.Equal(b[ipv4MinHeaderLen+4:ipv4MinHeaderLen+8], []byte{0, 9, 0, 5}) {
			t.Fatalf("the answer is not that of the question: % x", b)
		}
	}
	time.Sleep(50 * time.Millisecond)
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(out) != 0 || h.all != 0 || len(h.from) != 0 {
		t.Errorf("%d answers too many, %d still held, by %v", len(out), h.all, h.from)
	}
}

// The real one, where the system lets this process ping.
func TestTheSystemAsksTheThing(t *testing.T) {
	if err := CanPing(); err != nil {
		t.Skipf("not allowed here: %v", err)
	}
	ctx, stop := context.WithTimeout(context.Background(), 2*time.Second)
	defer stop()
	if err := askEcho(ctx, netip.MustParseAddr("127.0.0.1"), 3, bytes.Repeat([]byte{7}, 1400)); err != nil {
		t.Errorf("this machine does not answer itself: %v", err)
	}
	// An address of an example, where nobody is.
	late, end := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer end()
	if err := askEcho(late, netip.MustParseAddr("192.0.2.7"), 4, []byte("x")); err == nil {
		t.Error("nobody answered")
	}
}
