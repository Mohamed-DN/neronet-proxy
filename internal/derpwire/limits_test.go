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

func TestOneAddressCannotTakeEveryConnection(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	limited := Limits{PerAddress: 2, Total: 3}.Listen(ln)
	t.Cleanup(func() { _ = limited.Close() })
	accepted := make(chan net.Conn, 8)
	go func() {
		for {
			c, err := limited.Accept()
			if err != nil {
				return
			}
			accepted <- c
		}
	}()
	dial := func(from string) {
		t.Helper()
		d := net.Dialer{LocalAddr: &net.TCPAddr{IP: net.ParseIP(from)}}
		c, err := d.Dial("tcp", ln.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = c.Close() })
	}
	admitted := func() net.Conn {
		t.Helper()
		select {
		case c := <-accepted:
			return c
		case <-time.After(2 * time.Second):
			t.Fatal("a connection within the limits was refused")
			return nil
		}
	}
	dial("127.0.0.1")
	first := admitted()
	dial("127.0.0.1")
	admitted()
	dial("127.0.0.1")
	eventually(t, func() bool { return limited.Refused() == 1 })
	dial("127.0.0.2") // another address still gets in, and fills the relay
	admitted()
	dial("127.0.0.3")
	eventually(t, func() bool { return limited.Refused() == 2 })
	// Closing twice frees one place, not two.
	_ = first.Close()
	_ = first.Close()
	dial("127.0.0.1")
	admitted()
	dial("127.0.0.1")
	eventually(t, func() bool { return limited.Refused() == 3 })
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

func TestADeviceOverItsRateIsSlowedDownNotDisconnected(t *testing.T) {
	a, b := key.NewNode(), key.NewNode()
	const rate = 1_000_000
	r, err := NewRelay(key.NewNode().Raw32(), func([32]byte) bool { return true }, Limits{BytesPerSecond: rate}, t.Logf)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = r.Close() })
	s := httptest.NewTLSServer(r)
	t.Cleanup(s.Close)
	roots := x509.NewCertPool()
	roots.AddCert(s.Certificate())
	var received atomic.Int64
	pool := func(k key.NodePrivate, f func(string, [32]byte, []byte)) *Pool {
		p, err := NewPool(k.Raw32(), &tls.Config{RootCAs: roots}, f, t.Logf)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = p.Close() })
		if err := p.Configure([]Relay{{"r", s.URL + "/derp"}}); err != nil {
			t.Fatal(err)
		}
		return p
	}
	pa := pool(a, nil)
	pb := pool(b, func(_ string, _ [32]byte, p []byte) { received.Add(int64(len(p))) })
	eventually(t, func() bool { return len(pa.Homes()) == 1 && len(pb.Homes()) == 1 })
	// Three times the limit for two seconds, as a device that does not adapt would send.
	stop := time.Now().Add(2 * time.Second)
	for time.Now().Before(stop) {
		for range 30 {
			packet := make([]byte, 1000)
			packet[0] = wireGuardData
			if err := pa.Send("r", b.Public().Raw32(), packet); err != nil {
				t.Fatal(err)
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	// Half a second's worth goes at once, then the limit.
	if got := received.Load(); got < 3*rate/2 || got > 3*rate {
		t.Fatalf("%d bytes passed in 2 s with a limit of %d a second", got, rate)
	}
	if len(pa.Homes()) != 1 {
		t.Fatal("the device was disconnected")
	}
}
