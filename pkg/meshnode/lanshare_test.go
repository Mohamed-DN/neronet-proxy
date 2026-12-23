package meshnode

import (
	"context"
	"io"
	"net"
	"net/netip"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
)

func TestOnlyPrivateNetworksCanBeOffered(t *testing.T) {
	got, err := ParseLANNetworks(" 192.168.1.7/24, 10.0.0.0/8,,172.20.0.0/16 ")
	if err != nil || len(got) != 3 || got[0].String() != "192.168.1.0/24" {
		t.Fatalf("%v, %v", got, err)
	}
	if got, err := ParseLANNetworks(""); err != nil || got != nil {
		t.Fatalf("offered without being asked: %v, %v", got, err)
	}
	for _, bad := range []string{
		"192.168.1.1", "8.8.8.0/24", "192.0.0.0/8", "172.0.0.0/8", "0.0.0.0/0", "127.0.0.0/8", "169.254.0.0/16",
		"100.64.0.0/10", "fd00::/8", "x",
	} {
		if got, err := ParseLANNetworks(bad); err == nil {
			t.Errorf("%s was accepted as %v", bad, got)
		}
	}
}

// thing is a printer that says back what it hears, and then goodbye.
func thing(t *testing.T) net.Listener {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				_, _ = io.Copy(c, c)
				_, _ = c.Write([]byte("bye"))
				_ = c.Close()
			}()
		}
	}()
	return ln
}

func stateOf(l *lanShares, port uint16) string {
	i := slices.IndexFunc(l.states(), func(s control.LANShareState) bool { return s.Port == port })
	if i < 0 {
		return ""
	}
	return l.states()[i].State
}

// Two nodes over a real tunnel: b reaches the printer beside a, and nothing else of that network, for as long as the
// document names it.
func TestAThingOfTheHomeNetworkIsReachedThroughTheNode(t *testing.T) {
	a, b := newOverlayNode(t, "100.64.0.71/10"), newOverlayNode(t, "100.64.0.72/10")
	printer := thing(t)
	lan := newLANShares([]netip.Prefix{netip.MustParsePrefix("192.168.1.0/24")}, a.dev.LocalAddr(), a.dev.Listen)
	var mu sync.Mutex
	var dialled []string
	lan.dial = func(ctx context.Context, network, address string) (net.Conn, error) {
		mu.Lock()
		dialled = append(dialled, address)
		mu.Unlock()
		if address != "192.168.1.50:631" {
			return nil, io.ErrUnexpectedEOF
		}
		return (&net.Dialer{}).DialContext(ctx, network, printer.Addr().String())
	}
	defer lan.close()
	ma, mb := managerFor(t, a), managerFor(t, b)
	ma.lan = lan
	document := func(version uint64, shares ...control.LANShare) *control.NetmapResponse {
		doc := netmapFor(version, a.addr, allowAllPolicy("a", a.addr, b.addr), b.peerEntry("b"))
		doc.Self.LANShares = shares
		return doc
	}
	good := control.LANShare{Port: 6310, Host: "192.168.1.50", HostPort: 631}
	outside := control.LANShare{Port: 5432, Host: "172.18.0.5", HostPort: 5432}
	if err := ma.Apply(document(1, good, outside), time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := mb.Apply(netmapFor(1, b.addr, allowAllPolicy("b", b.addr, a.addr), a.peerEntry("a")), time.Now()); err != nil {
		t.Fatal(err)
	}

	dial := func(port string) (net.Conn, error) {
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		return b.dev.DialContext(ctx, "tcp", net.JoinHostPort(a.addr.String(), port))
	}
	c, err := dial("6310")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.Write([]byte("page")); err != nil {
		t.Fatal(err)
	}
	// The end of what is said gets through, and the answer after it too.
	_ = c.(interface{ CloseWrite() error }).CloseWrite()
	_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
	if got, err := io.ReadAll(c); err != nil || string(got) != "pagebye" {
		t.Fatalf("%q, %v", got, err)
	}
	if got := stateOf(lan, 6310); got != lanAnswers {
		t.Errorf("the printer %q", got)
	}
	if got := stateOf(lan, 5432); got != lanNotOffered {
		t.Errorf("a host outside the offered networks: %q", got)
	}
	if c, err := dial("5432"); err == nil {
		_ = c.Close()
		t.Error("a host outside the offered networks is reached")
	}

	// Taken away, also from whoever is using it.
	c, err = dial("6310")
	if err != nil {
		t.Fatal(err)
	}
	if err := ma.Apply(document(2), time.Now()); err != nil {
		t.Fatal(err)
	}
	_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := io.ReadAll(c); err != nil && isTimeout(err) {
		t.Error("the open connection outlived the service")
	}
	if c, err := dial("6310"); err == nil {
		_ = c.Close()
		t.Error("the port is still open")
	}
	if len(lan.states()) != 0 {
		t.Errorf("still reported: %v", lan.states())
	}
	mu.Lock()
	defer mu.Unlock()
	for _, address := range dialled {
		if address != "192.168.1.50:631" {
			t.Errorf("dialled %s", address)
		}
	}
}

func isTimeout(err error) bool {
	e, ok := err.(net.Error)
	return ok && e.Timeout()
}

func TestAThingThatDoesNotAnswerIsSaidSo(t *testing.T) {
	a := newOverlayNode(t, "100.64.0.73/10")
	busy, err := a.dev.Listen("tcp", net.JoinHostPort(a.addr.String(), "80"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = busy.Close() }()
	lan := newLANShares([]netip.Prefix{netip.MustParsePrefix("192.168.1.0/24")}, a.dev.LocalAddr(), a.dev.Listen)
	lan.dial = func(context.Context, string, string) (net.Conn, error) { return nil, io.ErrUnexpectedEOF }
	wanted := []control.LANShare{{Port: 554, Host: "192.168.1.60", HostPort: 554}, {Port: 80, Host: "192.168.1.60", HostPort: 80}}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	go lan.run(ctx, func() []control.LANShare { return wanted })
	lan.add(wanted)
	eventually(t, "the state of the camera", func() bool { return stateOf(lan, 554) == lanNoAnswer })
	if got := stateOf(lan, 80); got != lanPortInUse {
		t.Errorf("a port that is in use: %q", got)
	}
	_ = busy.Close()
	eventually(t, "the port that is free now", func() bool { lan.add(wanted); return stateOf(lan, 80) == lanNoAnswer })
}

func TestAQuietConnectionEnds(t *testing.T) {
	a1, a2 := net.Pipe()
	b1, b2 := net.Pipe()
	defer func() { _ = a1.Close(); _ = b2.Close() }()
	ended := make(chan struct{})
	go func() { join(a2, b1, 50*time.Millisecond); close(ended) }()
	select {
	case <-ended:
	case <-time.After(5 * time.Second):
		t.Fatal("a connection nothing passes through stays for ever")
	}
}
