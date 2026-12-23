package transport

import (
	"context"
	"fmt"
	"net"
	"net/netip"
	"slices"
	"sync"
	"testing"
	"time"

	"golang.zx2c4.com/wireguard/conn"

	"github.com/sovereign/proxy/v4/pkg/nat"
)

// asked is a UDP transport that keeps the last packet sent.
type asked struct {
	fakeTransport
	mu     sync.Mutex
	packet []byte
}

func (a *asked) Send(bufs [][]byte, ep conn.Endpoint) error {
	a.mu.Lock()
	a.packet = append([]byte(nil), bufs[0]...)
	a.mu.Unlock()
	return a.fakeTransport.Send(bufs, ep)
}

func answerTo(t *testing.T, question []byte, addr string) []byte {
	t.Helper()
	q, err := nat.DecodeSTUN(question)
	if err != nil {
		t.Fatal(err)
	}
	m := &nat.STUNMessage{Type: nat.STUNBindingResponse, MagicCookie: nat.STUNMagicCookie, TransactionID: q.TransactionID, Attributes: map[uint16][]byte{}}
	m.SetXORMappedAddress(net.UDPAddrFromAddrPort(netip.MustParseAddrPort(addr)))
	return m.Encode()
}

func TestTheOutsideAddressIsTakenOnlyFromTheServerAsked(t *testing.T) {
	udp := &asked{}
	at := time.Now()
	m := NewMux(Config{Relays: []Relay{{Region: "a", URL: "https://192.0.2.1:8443"}}}, []string{UDP, DERP})
	m.now = func() time.Time { return at }
	m.open[UDP] = udp
	// receive passes a packet through the Mux and reports whether WireGuard would see it.
	receive := func(packet []byte, from string) bool {
		inner, err := conn.NewStdNetBind().ParseEndpoint(from)
		if err != nil {
			t.Fatal(err)
		}
		sizes, eps := []int{0}, []conn.Endpoint{nil}
		fn := m.wrapReceive(UDP, func([][]byte, []int, []conn.Endpoint) (int, error) {
			sizes[0], eps[0] = len(packet), inner
			return 1, nil
		})
		if _, err := fn([][]byte{packet}, sizes, eps); err != nil {
			t.Fatal(err)
		}
		return sizes[0] != 0
	}
	ask := func() []byte {
		m.AskAddress(context.Background())
		return udp.packet
	}

	question := ask()
	if len(question) < 44 {
		t.Fatalf("a question of %d bytes gets no answer", len(question))
	}
	for name, try := range map[string]struct {
		packet []byte
		from   string
	}{
		"another host":     {answerTo(t, question, "203.0.113.9:4000"), "192.0.2.66:8443"},
		"another question": {answerTo(t, mustQuestion(t), "203.0.113.9:4000"), "192.0.2.1:8443"},
		"port zero":        {answerTo(t, question, "203.0.113.9:0"), "192.0.2.1:8443"},
	} {
		if receive(try.packet, try.from) {
			t.Errorf("%s: handed to WireGuard", name)
		}
		if got := m.Addresses(); len(got) != 0 {
			t.Fatalf("%s: believed, %v", name, got)
		}
	}

	receive(answerTo(t, question, "203.0.113.9:4000"), "192.0.2.1:8443")
	want := netip.MustParseAddrPort("203.0.113.9:4000")
	if got := m.Addresses(); len(got) != 1 || got[0] != want {
		t.Fatalf("addresses %v", got)
	}
	receive(answerTo(t, question, "203.0.113.10:1"), "192.0.2.1:8443")
	if got := m.Addresses(); len(got) != 1 || got[0] != want {
		t.Fatalf("a second answer to one question was believed: %v", got)
	}
	at = at.Add(stunValidFor + time.Second)
	if got := m.Addresses(); len(got) != 0 {
		t.Fatalf("still believed after %s: %v", stunValidFor, got)
	}

	late := ask()
	at = at.Add(stunOpenFor + time.Second)
	receive(answerTo(t, late, "203.0.113.9:4000"), "192.0.2.1:8443")
	if got := m.Addresses(); len(got) != 0 {
		t.Fatalf("a late answer was believed: %v", got)
	}
}

func mustQuestion(t *testing.T) []byte {
	t.Helper()
	q, err := nat.NewSTUNBindingRequest()
	if err != nil {
		t.Fatal(err)
	}
	return q.Encode()
}

func TestNothingIsAskedWhereUDPIsNotAllowed(t *testing.T) {
	udp := &asked{}
	m := NewMux(Config{Relays: []Relay{{Region: "a", URL: "https://192.0.2.1:8443"}}}, []string{DERP})
	m.open[UDP] = udp
	m.AskAddress(context.Background())
	if udp.count() != 0 {
		t.Fatal("a question left over a transport the policy does not allow")
	}
}

func TestAChangeOfNetworkForgetsTheOldPaths(t *testing.T) {
	l := newClimbLab(t)
	l.send(t, l.from(UDP), 1)
	l.reflexive.answers = map[netip.AddrPort]stunAnswer{
		netip.MustParseAddrPort("192.0.2.1:8443"): {addr: netip.MustParseAddrPort("203.0.113.9:4000"), at: l.at},
	}
	l.NetworkChanged()
	if got := l.Addresses(); len(got) != 0 {
		t.Fatalf("outside address of the old network kept: %v", got)
	}
	l.ps.mu.Lock()
	defer l.ps.mu.Unlock()
	if !l.ps.lastAuthenticated.IsZero() || l.ps.climb.best.ep != nil {
		t.Fatal("the old network's evidence still counts")
	}
}

// A node learns its peers' addresses, and gets its relay connection, moments after its first handshake attempt.
func TestAnUnansweredHandshakeGoesOverPathsLearnedLater(t *testing.T) {
	const key = "b005aa0d27d35fe403f232630cb434f03a8fde5b758b132fb3d4ed15bcf6033b"
	newLab := func(derpErr error) (*Mux, *fakeTransport, *fakeTransport) {
		m := NewMux(Config{Relays: []Relay{{Region: "derp-a"}}}, []string{UDP, DERP}, WithStagger(time.Millisecond))
		udp, derp := &fakeTransport{}, &fakeTransport{err: derpErr}
		m.open[UDP], m.open[DERP] = udp, derp
		return m, udp, derp
	}
	std := conn.NewStdNetBind()
	udpEP, _ := std.ParseEndpoint("10.0.0.2:51820")
	derpEP, _ := std.ParseEndpoint("10.0.0.3:8443")
	eventually := func(what string, ok func() bool) {
		t.Helper()
		for deadline := time.Now().Add(3 * time.Second); !ok(); time.Sleep(5 * time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatal(what)
			}
		}
	}

	m, udp, derp := newLab(net.ErrClosed)
	ps := &peerState{key: key, paths: []candidate{{tr: DERP, addr: derpEP.DstToString(), ep: derpEP}}}
	m.peers.byKey[key] = ps
	_ = m.Send([][]byte{wirePacket(msgInitiation, sizeInitiation)}, newPeerLevel(ps))
	derp.mu.Lock()
	derp.err = nil
	derp.mu.Unlock()
	eventually("the relay came up and never got the handshake", func() bool { return derp.count() == 1 })

	withSpec(t)
	if err := m.SetPeerPaths(key, []PathSpec{{Transport: UDP, Address: udpEP.DstToString()}}); err != nil {
		t.Fatal(err)
	}
	eventually("a path learned later never got the handshake", func() bool { return udp.count() == 1 })
}

// withSpec registers a UDP transport for one test; this package's tests otherwise run without any.
func withSpec(t *testing.T) {
	t.Helper()
	registryMu.Lock()
	defer registryMu.Unlock()
	if _, ok := registry[UDP]; ok {
		return
	}
	registry[UDP] = Spec{Name: UDP, BatchSize: 1, ParseEndpoint: func(s string) (conn.Endpoint, error) {
		return conn.NewStdNetBind().ParseEndpoint(s)
	}, New: func(Config) (Transport, error) { return &fakeTransport{}, nil }}
	t.Cleanup(func() {
		registryMu.Lock()
		delete(registry, UDP)
		registryMu.Unlock()
	})
}

func TestAnOutsideAddressHasOneSteadyPort(t *testing.T) {
	at := time.Now()
	m := NewMux(Config{}, []string{UDP})
	m.now = func() time.Time { return at }
	r := &m.reflexive
	r.open, r.answers = map[[12]byte]stunQuestion{}, map[netip.AddrPort]stunAnswer{}
	// answer is what a server says 20 seconds after the last one, and it returns the addresses the node then declares.
	answer := func(server, seen string) []netip.AddrPort {
		t.Helper()
		at = at.Add(20 * time.Second)
		q := mustQuestion(t)
		r.open[[12]byte(q[8:20])] = stunQuestion{netip.MustParseAddrPort(server), at}
		from, err := conn.NewStdNetBind().ParseEndpoint(server)
		if err != nil {
			t.Fatal(err)
		}
		m.takeSTUNAnswer(answerTo(t, q, seen), from)
		return m.Addresses()
	}
	const one, two = "192.0.2.1:8443", "192.0.2.2:8443"
	want := func(got []netip.AddrPort, addresses ...string) {
		t.Helper()
		var out []string
		for _, a := range got {
			out = append(out, a.String())
		}
		if !slices.Equal(out, addresses) {
			t.Fatalf("declared %v, not %v", out, addresses)
		}
	}
	want(answer(one, "203.0.113.9:4000"), "203.0.113.9:4000")
	want(answer(two, "203.0.113.9:4000"), "203.0.113.9:4000")
	// Another port for every destination, and new ones every time.
	for port := 5000; port < 5006; port++ {
		want(answer(one, fmt.Sprintf("203.0.113.9:%d", port)), "203.0.113.9:4000")
		want(answer(two, fmt.Sprintf("203.0.113.9:%d", port+100)), "203.0.113.9:4000")
	}
	// The same with one server only: the first move could be a router that was restarted, the next ones are not.
	at = at.Add(stunValidFor + time.Second)
	want(m.Addresses())
	want(answer(one, "203.0.113.9:6000"), "203.0.113.9:6000")
	want(answer(one, "203.0.113.9:6001"), "203.0.113.9:6001")
	want(answer(one, "203.0.113.9:6002"), "203.0.113.9:6001")
	want(answer(one, "203.0.113.9:6003"), "203.0.113.9:6001")
	// Steady again, and another address is told at once.
	want(answer(one, "203.0.113.9:6003"), "203.0.113.9:6003")
	want(answer(one, "203.0.113.10:7000"), "203.0.113.10:7000")
}

// Names that cannot be resolved cost the time of one, not of each.
func TestAskingWithoutDNSIsShort(t *testing.T) {
	old := net.DefaultResolver
	t.Cleanup(func() { net.DefaultResolver = old })
	net.DefaultResolver = &net.Resolver{PreferGo: true, Dial: func(ctx context.Context, _, _ string) (net.Conn, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	}}
	var relays []Relay
	for _, name := range []string{"a", "b", "c", "d"} {
		relays = append(relays, Relay{Region: name, URL: "https://" + name + ".example:8443"})
	}
	m := NewMux(Config{Relays: relays}, []string{UDP})
	m.open[UDP] = &asked{}
	begun := time.Now()
	m.AskAddress(context.Background())
	if took := time.Since(begun); took > stunResolveFor+time.Second {
		t.Fatalf("took %v", took)
	}
}
