package derpwire

import (
	"crypto/tls"
	"crypto/x509"
	"net"
	"net/http/httptest"
	"net/netip"
	"sync/atomic"
	"testing"
	"time"

	"tailscale.com/types/key"
)

// arrivals is a listener whose connections come from wherever the test says.
type arrivals chan net.Conn

func (a arrivals) Accept() (net.Conn, error) {
	c, ok := <-a
	if !ok {
		return nil, net.ErrClosed
	}
	return c, nil
}
func (a arrivals) Close() error   { return nil }
func (a arrivals) Addr() net.Addr { return &net.TCPAddr{} }

type arrival struct {
	net.Conn
	from   net.Addr
	closed atomic.Bool
}

func (a *arrival) RemoteAddr() net.Addr { return a.from }
func (a *arrival) Close() error         { a.closed.Store(true); return nil }

func TestConnectionLimits(t *testing.T) {
	in := make(arrivals, 1)
	limited := Limits{PerAddress: 2, Total: 3}.Listen(in)
	last := arrival{from: &net.TCPAddr{IP: net.IPv4(203, 0, 113, 99)}}
	// from returns the relay's end of a connection from an address, nil when the relay refused it.
	from := func(ip string) (*limitedConn, *arrival) {
		t.Helper()
		a := &arrival{from: &net.TCPAddr{IP: net.ParseIP(ip), Port: 1}}
		in <- a
		got := make(chan net.Conn, 1)
		go func() { c, _ := limited.Accept(); got <- c }()
		select {
		case c := <-got:
			return c.(*limitedConn), a
		case <-time.After(100 * time.Millisecond):
			if !a.closed.Load() {
				t.Fatal("a refused connection stays open")
			}
			in <- &last // lets the Accept above end
			c := <-got
			_ = c.Close()
			return nil, a
		}
	}
	first, _ := from("192.0.2.1")
	if second, _ := from("192.0.2.1"); first == nil || second == nil {
		t.Fatal("a connection within the limits was refused")
	}
	if c, _ := from("192.0.2.1"); c != nil {
		t.Fatal("one address got more connections than its limit")
	}
	// Closing twice frees one place, not two.
	_, _ = first.Close(), first.Close()
	if c, _ := from("192.0.2.1"); c == nil {
		t.Fatal("a closed connection still counts")
	}
	if c, _ := from("192.0.2.1"); c != nil {
		t.Fatal("closing one connection twice made room for two")
	}

	// Everybody behind a proxy comes from this computer. Silent strangers push out only each other.
	device, _ := from("127.0.0.1")
	if err := device.admit(); err != nil {
		t.Fatal(err)
	}
	var strangers []*arrival
	for range limited.limits.mostWaiting() + 5 {
		c, a := from("127.0.0.1")
		if c == nil {
			t.Fatal("a stranger's connections keep others out")
		}
		strangers = append(strangers, a)
	}
	if !strangers[0].closed.Load() || strangers[len(strangers)-1].closed.Load() {
		t.Fatal("not the oldest waiting connections were closed")
	}
	if device.closed {
		t.Fatal("an admitted device lost its connection to strangers")
	}
	for i := range 3 {
		c, _ := from("::1")
		if err := c.admit(); (err == nil) != (i < 2) {
			t.Fatalf("admitted connection %d of 3: %v", i+2, err)
		}
	}
}

func TestIPv6AddressesOfOneSubscriberCountTogether(t *testing.T) {
	at := func(s string) netip.Prefix { return sourceOf(net.TCPAddrFromAddrPort(netip.MustParseAddrPort(s))) }
	if at("[2001:db8:1:2::1]:1") != at("[2001:db8:1:2:ffff::9]:2") {
		t.Error("two addresses in one /64 are counted apart")
	}
	if at("[2001:db8:1:2::1]:1") == at("[2001:db8:1:3::1]:1") || at("192.0.2.1:1") == at("192.0.2.2:1") {
		t.Error("two subscribers are counted together")
	}
	if at("[::ffff:192.0.2.1]:1") != at("192.0.2.1:9") {
		t.Error("an IPv4 address is counted twice when it arrives on an IPv6 socket")
	}
}

// testRelay is a relay that admits everybody, and pools of connections to it.
func testRelay(t *testing.T, limits Limits) (pool func(key.NodePrivate, Handler) *Pool, relay *RelayServer) {
	t.Helper()
	r, err := NewRelay(key.NewNode().Raw32(), func([32]byte) bool { return true }, limits, t.Logf)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = r.Close() })
	s := httptest.NewUnstartedServer(r)
	s.Listener = limits.Listen(s.Listener)
	s.StartTLS()
	t.Cleanup(s.Close)
	roots := x509.NewCertPool()
	roots.AddCert(s.Certificate())
	return func(k key.NodePrivate, f Handler) *Pool {
		t.Helper()
		p, err := NewPool(k.Raw32(), &tls.Config{RootCAs: roots}, f, t.Logf)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = p.Close() })
		if err := p.Configure([]Relay{{"r", s.URL + "/derp"}}); err != nil {
			t.Fatal(err)
		}
		eventually(t, func() bool { return len(p.Homes()) == 1 })
		return p
	}, r
}

func TestADeviceOverItsRateIsSlowedDownNotDisconnected(t *testing.T) {
	const rate = 500_000
	for name, connections := range map[string]int{"one connection": 1, "three connections": 3} {
		t.Run(name, func(t *testing.T) {
			pool, _ := testRelay(t, Limits{BytesPerSecond: rate})
			a, b := key.NewNode(), key.NewNode()
			var received atomic.Int64
			pool(b, func(_ string, _ [32]byte, p []byte) { received.Add(int64(len(p))) })
			var from []*Pool
			for range connections {
				from = append(from, pool(a, nil))
			}
			// Three times the limit for two seconds, as a device that does not adapt would send. A busy computer may not
			// manage that much, and what was never sent cannot arrive.
			begun, sent := time.Now(), 0
			for time.Since(begun) < 2*time.Second {
				for float64(sent) < 3*rate*time.Since(begun).Seconds() && time.Since(begun) < 2*time.Second {
					packet := make([]byte, 1000)
					packet[0] = wireGuardData
					if err := from[sent/len(packet)%connections].Send("r", b.Public().Raw32(), packet); err != nil {
						t.Fatal(err)
					}
					sent += len(packet)
				}
				time.Sleep(10 * time.Millisecond)
			}
			// Half a second's worth goes at once, then the limit.
			if got := received.Load(); got < min(3*rate/2, int64(sent)*9/10) || got > 3*rate {
				t.Fatalf("%d bytes of %d passed in 2 s with a limit of %d a second", got, sent, rate)
			}
			t.Logf("%d bytes of %d passed", received.Load(), sent)
			for _, p := range from {
				if len(p.Homes()) != 1 {
					t.Fatal("the device was disconnected")
				}
			}
		})
	}
}

func TestADeviceKeepsItsNewestConnections(t *testing.T) {
	pool, relay := testRelay(t, Limits{})
	k := key.NewNode()
	open := func() int {
		relay.gate.mu.Lock()
		defer relay.gate.mu.Unlock()
		if d := relay.gate.devices[k.Public().Raw32()]; d != nil {
			return len(d.open)
		}
		return 0
	}
	var pools []*Pool
	for range connectionsPerKey {
		pools = append(pools, pool(k, nil))
	}
	eventually(t, func() bool { return open() == connectionsPerKey })
	pool(k, nil)
	eventually(t, func() bool { return len(pools[0].Homes()) == 0 })
	for _, p := range pools[1:] {
		if len(p.Homes()) != 1 {
			t.Error("a newer connection was closed instead of the oldest")
		}
	}
	for _, p := range pools {
		_ = p.Close()
	}
	eventually(t, func() bool { return open() == 1 })
}

func TestConnectionsOfADeviceThatComeTogetherDoNotStay(t *testing.T) {
	g := newGate(0)
	arrivals := make([]*arrival, 200)
	start := make(chan struct{})
	for i := range arrivals {
		arrivals[i] = &arrival{}
		c := &gatedConn{Conn: arrivals[i], gate: g, done: make(chan struct{})}
		go func() {
			<-start
			if err := g.enter(c); err != nil {
				t.Error(err)
			}
		}()
	}
	close(start)
	open := func() (n int) {
		for _, a := range arrivals {
			if !a.closed.Load() {
				n++
			}
		}
		return n
	}
	eventually(t, func() bool { return open() <= connectionsPerKey })
	time.Sleep(50 * time.Millisecond)
	if n := open(); n != connectionsPerKey {
		t.Fatalf("%d connections stay open, not the newest %d", n, connectionsPerKey)
	}
}

func TestTheAllowanceIsNotRefilledByComingBack(t *testing.T) {
	const rate = 1000
	g := newGate(rate)
	k := [32]byte{1}
	come := func() *gatedConn {
		t.Helper()
		c := &gatedConn{Conn: &arrival{}, gate: g, key: k, done: make(chan struct{})}
		if err := g.enter(c); err != nil {
			t.Fatal(err)
		}
		return c
	}
	first := come()
	first.device.bucket.take(rate/2, time.Now())
	_ = first.Close()
	second := come()
	if wait := second.device.bucket.take(rate/2, time.Now()); wait < 300*time.Millisecond {
		t.Fatalf("a device that came back sends its half second's worth again after %v", wait)
	}
	_ = second.Close()
	eventually(t, func() bool {
		g.mu.Lock()
		defer g.mu.Unlock()
		return len(g.devices) == 0
	})
}

func TestARestartedRelayHasRoomForItsDevicesToComeTogether(t *testing.T) {
	limited := DefaultLimits.Listen(nil)
	for i := range 2500 {
		a := &arrival{from: &net.TCPAddr{IP: net.IPv4(192, 0, byte(i>>8), byte(i))}}
		if limited.enter(a) == nil {
			t.Fatal("refused")
		}
	}
	if n := limited.Refused(); n > 0 {
		t.Fatalf("%d of 2500 devices were pushed out", n)
	}
}

func TestAFrameNoPacketNeedsEndsTheConnection(t *testing.T) {
	pool, _ := testRelay(t, Limits{})
	a, b := key.NewNode(), key.NewNode()
	got := make(chan int, 4)
	pool(b, func(_ string, _ [32]byte, p []byte) { got <- len(p) })
	p := pool(a, nil)
	for _, size := range []int{1, 148, largestPacket} {
		if err := p.Send("r", b.Public().Raw32(), make([]byte, size)); err != nil {
			t.Fatal(err)
		}
		select {
		case n := <-got:
			if n != size {
				t.Fatalf("%d bytes arrived of %d", n, size)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("a packet of %d bytes did not arrive", size)
		}
	}
	if err := p.Send("r", b.Public().Raw32(), make([]byte, largestPacket+1)); err != nil {
		t.Fatal(err)
	}
	eventually(t, func() bool { return len(p.Homes()) == 0 })
	if len(got) != 0 {
		t.Fatal("the large frame was passed on")
	}
}
