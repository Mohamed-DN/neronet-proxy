package meshnode

import (
	"context"
	"io"
	"net"
	"net/netip"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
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
	ma := managerFor(t, a)
	lan := newLANShares([]netip.Prefix{netip.MustParsePrefix("192.168.1.0/24")}, a.dev.LocalAddr(), a.dev.Listen, ma.lanAdmits)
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
	mb := managerFor(t, b)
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
	// In use, not only dialled: the visitor's side is connected a moment before this node has the connection.
	if _, err := c.Write([]byte("page")); err != nil {
		t.Fatal(err)
	}
	_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := io.ReadFull(c, make([]byte, len("page"))); err != nil {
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

func everybody(netip.Addr, uint16) bool { return true }

func isTimeout(err error) bool {
	e, ok := err.(net.Error)
	return ok && e.Timeout()
}

// A connection that this side ended holds the port for a minute more. A thing that changes must not lose it for that.
func TestAThingThatChangesKeepsItsPort(t *testing.T) {
	a, b := newOverlayNode(t, "100.64.0.77/10"), newOverlayNode(t, "100.64.0.78/10")
	printer := thing(t)
	ma, mb := managerFor(t, a), managerFor(t, b)
	lan := newLANShares([]netip.Prefix{netip.MustParsePrefix("192.168.1.0/24")}, a.dev.LocalAddr(), a.dev.Listen, ma.lanAdmits)
	lan.dial = func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, printer.Addr().String())
	}
	defer lan.close()
	ma.lan = lan
	apply := func(version uint64, share control.LANShare) {
		t.Helper()
		doc := netmapFor(version, a.addr, allowAllPolicy("a", a.addr, b.addr), b.peerEntry("b"))
		doc.Self.LANShares = []control.LANShare{share}
		if err := ma.Apply(doc, time.Now()); err != nil {
			t.Fatal(err)
		}
	}
	dial := func() net.Conn {
		t.Helper()
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		c, err := b.dev.DialContext(ctx, "tcp", net.JoinHostPort(a.addr.String(), "6310"))
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	apply(1, control.LANShare{Port: 6310, Host: "192.168.1.50", HostPort: 631})
	if err := mb.Apply(netmapFor(1, b.addr, allowAllPolicy("b", b.addr, a.addr), a.peerEntry("a")), time.Now()); err != nil {
		t.Fatal(err)
	}
	if c := dial(); !heard(c) {
		t.Fatal("the printer is not reached")
	}
	apply(2, control.LANShare{Port: 6310, Host: "192.168.1.51", HostPort: 631})
	if c := dial(); !heard(c) {
		t.Error("the printer at its new address is not reached")
	}
}

func TestAThingThatDoesNotAnswerIsSaidSo(t *testing.T) {
	a := newOverlayNode(t, "100.64.0.73/10")
	busy, err := a.dev.Listen("tcp", net.JoinHostPort(a.addr.String(), "80"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = busy.Close() }()
	lan := newLANShares([]netip.Prefix{netip.MustParsePrefix("192.168.1.0/24")}, a.dev.LocalAddr(), a.dev.Listen, everybody)
	lan.dial = func(context.Context, string, string) (net.Conn, error) { return nil, io.ErrUnexpectedEOF }
	wanted := []control.LANShare{{Port: 554, Host: "192.168.1.60", HostPort: 554}, {Port: 80, Host: "192.168.1.60", HostPort: 80}}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	go lan.run(ctx)
	lan.add(wanted)
	eventually(t, "the state of the camera", func() bool { return stateOf(lan, 554) == lanNoAnswer })
	if got := stateOf(lan, 80); got != "" {
		t.Errorf("a port that may be free in a moment is reported: %q", got)
	}
	lan.mu.Lock()
	lan.busy[80] = time.Now().Add(-lanPortWait)
	lan.mu.Unlock()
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
	go func() { newLANConn(a2, netip.Addr{}).pass(b1, 50*time.Millisecond, time.Minute); close(ended) }()
	select {
	case <-ended:
	case <-time.After(5 * time.Second):
		t.Fatal("a connection nothing passes through stays for ever")
	}
}

// lanHere is what a node in TUN mode has: the port is a socket of the system, here on the loopback address.
func lanHere(t *testing.T, admits func(netip.Addr, uint16) bool) (*lanShares, control.LANShare, func() net.Conn) {
	t.Helper()
	printer := thing(t)
	free, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := free.Addr().(*net.TCPAddr).AddrPort().Port()
	_ = free.Close()
	lan := newLANShares([]netip.Prefix{netip.MustParsePrefix("192.168.1.0/24")}, netip.MustParseAddr("127.0.0.1"), net.Listen, admits)
	lan.dial = func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, printer.Addr().String())
	}
	t.Cleanup(lan.close)
	return lan, control.LANShare{Port: port, Host: "192.168.1.50", HostPort: 631}, func() net.Conn {
		c, err := net.Dial("tcp", netip.AddrPortFrom(lan.self, port).String())
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = c.Close() })
		return c
	}
}

func heard(c net.Conn) bool {
	_ = c.SetDeadline(time.Now().Add(5 * time.Second))
	_, _ = c.Write([]byte("x"))
	n, _ := io.ReadFull(c, make([]byte, 1))
	return n == 1
}

func TestAMachineBesideTheNodeDoesNotReachTheThing(t *testing.T) {
	a := newOverlayNode(t, "100.64.0.74/10")
	m := managerFor(t, a)
	peer, other, beside := netip.MustParseAddr("100.64.0.75"), netip.MustParseAddr("100.64.0.76"), netip.MustParseAddr("192.168.1.9")
	if m.lanAdmits(peer, 631) {
		t.Error("a device gets in without a policy")
	}
	// Also when a policy names it by mistake: it did not come through the tunnel.
	a.netfilter.UpdatePolicy(allowAllPolicy("a", a.addr, peer, beside))
	if !m.lanAdmits(peer, 631) || m.lanAdmits(other, 631) || m.lanAdmits(beside, 631) {
		t.Errorf("admitted: the peer %v, a device without access %v, a machine beside the node %v",
			m.lanAdmits(peer, 631), m.lanAdmits(other, 631), m.lanAdmits(beside, 631))
	}

	lan, share, dial := lanHere(t, m.lanAdmits)
	lan.add([]control.LANShare{share})
	if heard(dial()) {
		t.Error("a machine that is not in the network reached the printer")
	}
}

func TestWhoLosesTheAccessLosesTheConnection(t *testing.T) {
	var in atomic.Bool
	in.Store(true)
	lan, share, dial := lanHere(t, func(netip.Addr, uint16) bool { return in.Load() })
	lan.add([]control.LANShare{share})
	c := dial()
	if !heard(c) {
		t.Fatal("the printer is not reached")
	}
	in.Store(false)
	lan.add([]control.LANShare{share})
	if heard(c) {
		t.Error("the connection outlived the access")
	}
}

func TestOneDeviceDoesNotTakeEveryPlace(t *testing.T) {
	lan, share, dial := lanHere(t, everybody)
	lan.add([]control.LANShare{share})
	for i := range maxLANConnsFrom {
		if !heard(dial()) {
			t.Fatalf("connection %d of %d is refused", i+1, maxLANConnsFrom)
		}
	}
	if heard(dial()) {
		t.Error("one more than a device may hold")
	}

	// A phone that switched the tunnel off: its connections are quiet, and it comes back with new ones.
	lan.mu.Lock()
	port := lan.open[share]
	lan.mu.Unlock()
	port.mu.Lock()
	var gone *lanConn
	for c := range port.conns {
		if gone == nil {
			gone = c
			c.last.Store(time.Now().Add(-2 * lanQuiet).UnixNano())
		}
	}
	port.mu.Unlock()
	if !heard(dial()) {
		t.Fatal("a device whose old connections are quiet is locked out")
	}
	port.mu.Lock()
	_, stays := port.conns[gone]
	held := len(port.conns)
	port.mu.Unlock()
	if stays || held != maxLANConnsFrom {
		t.Errorf("%d connections, the quiet one among them: %v", held, stays)
	}
	if heard(dial()) {
		t.Error("a connection in use made room")
	}
}

// A visitor that has said everything still waits for the thing, and the thing's side must end with the service too.
func TestTheThingsSideEndsWithTheService(t *testing.T) {
	silent, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = silent.Close() }()
	lan, share, dial := lanHere(t, everybody)
	lan.dial = func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, silent.Addr().String())
	}
	lan.add([]control.LANShare{share})
	c := dial()
	_, _ = c.Write([]byte("x"))
	_ = c.(*net.TCPConn).CloseWrite()
	thing, err := silent.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = thing.Close() }()
	_ = thing.SetReadDeadline(time.Now().Add(5 * time.Second))
	if got, err := io.ReadAll(thing); err != nil || string(got) != "x" {
		t.Fatalf("%q, %v", got, err)
	}
	lan.keep(nil)
	eventually(t, "the end of the connection to the thing", func() bool {
		_, err := thing.Write([]byte("y"))
		return err != nil
	})
}

func TestAConnectionHalfDoneEndsSooner(t *testing.T) {
	a1, a2 := net.Pipe()
	b1, b2 := net.Pipe()
	defer func() { _ = b2.Close() }()
	ended := make(chan struct{})
	go func() {
		newLANConn(a2, netip.Addr{}).pass(halfCloser{b1}, time.Hour, 50*time.Millisecond)
		close(ended)
	}()
	_ = a1.Close()
	select {
	case <-ended:
	case <-time.After(5 * time.Second):
		t.Fatal("it waits as long as one that both sides still use")
	}
}

// halfCloser takes the end of what is said and stays open, as a thing that does not answer does.
type halfCloser struct{ net.Conn }

func (halfCloser) CloseWrite() error { return nil }

// The look every few minutes opens again what was in use, and must not bring back what a document took away.
func TestTheRegularLookOpensNothingThatWasTakenAway(t *testing.T) {
	lan, share, _ := lanHere(t, everybody)
	wanted := []control.LANShare{share}
	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Go(func() {
		for {
			select {
			case <-stop:
				return
			default:
				lan.mu.Lock()
				lan.openLocked()
				lan.mu.Unlock()
			}
		}
	})
	for range 300 {
		lan.add(wanted)
		lan.keep(nil)
		time.Sleep(100 * time.Microsecond)
		lan.mu.Lock()
		open := len(lan.open)
		lan.mu.Unlock()
		if open != 0 {
			t.Error("a thing is open again after it was taken away")
			break
		}
	}
	close(stop)
	wg.Wait()
}

func TestANodeOutOfTheMeshClosesTheThings(t *testing.T) {
	a, b := newOverlayNode(t, "100.64.0.77/10"), newOverlayNode(t, "100.64.0.78/10")
	m := managerFor(t, a)
	var share control.LANShare
	m.lan, share, _ = lanHere(t, m.lanAdmits)
	document := func(version uint64) *control.NetmapResponse {
		doc := netmapFor(version, a.addr, allowAllPolicy("a", a.addr, b.addr), b.peerEntry("b"))
		doc.Self.LANShares = []control.LANShare{share}
		return doc
	}
	open := func() int {
		m.lan.mu.Lock()
		defer m.lan.mu.Unlock()
		m.lan.openLocked() // as the regular look does
		return len(m.lan.open)
	}
	if err := m.Apply(document(1), time.Now()); err != nil || open() != 1 {
		t.Fatalf("%d open, %v", open(), err)
	}
	refuse(m, 1)
	m.Exclude()
	if open() != 0 {
		t.Error("open although the node is out, while its peers could not be removed yet")
	}
	m.Exclude()
	if open() != 0 {
		t.Error("open although the node is out")
	}
	if err := m.Apply(document(2), time.Now()); err != nil || open() != 1 {
		t.Errorf("after the node came back: %d open, %v", open(), err)
	}
}

func TestOnlyThingsAreOffered(t *testing.T) {
	lan := newLANShares([]netip.Prefix{netip.MustParsePrefix("192.168.1.0/24")}, netip.Addr{}, net.Listen, everybody)
	lan.own = func() []netip.Addr { return []netip.Addr{netip.MustParseAddr("192.168.1.20")} }
	for host, want := range map[string]bool{
		"192.168.1.50": true, "192.168.1.20": false, "192.168.1.0": false, "192.168.1.255": false, "192.168.2.50": false, "printer": false,
	} {
		if got := lan.offered(control.LANShare{Port: 1, Host: host, HostPort: 1}); got != want {
			t.Errorf("%s: %v", host, got)
		}
	}
}

func TestAContainerDoesNotOfferTheNetworkOfItsContainers(t *testing.T) {
	t.Setenv("SOVEREIGN_LAN_NETWORKS", "auto")
	t.Setenv("SOVEREIGN_LAN_AUTO", "false")
	if got, err := LANNetworksFromEnv(); err != nil || len(got) != 0 {
		t.Errorf("%v, %v", got, err)
	}
	t.Setenv("SOVEREIGN_LAN_NETWORKS", "192.168.1.0/24")
	if got, err := LANNetworksFromEnv(); err != nil || len(got) != 1 {
		t.Errorf("a network that is named: %v, %v", got, err)
	}
}

// A phone that restarts or loses its line says goodbye to nothing, also in the middle of an answer. The service hears of it
// all the same. A device that is only quiet, or takes nothing for a while, keeps its connection.
func TestAServiceIsLeftWhenTheDeviceIsGone(t *testing.T) {
	const idle, every, missed = 300 * time.Millisecond, 200 * time.Millisecond, 4
	const longer = 2 * (idle + missed*every) // than a device that is gone is waited for
	over := func(far net.Conn, what string) {
		t.Helper()
		_ = far.SetReadDeadline(time.Now().Add(15 * time.Second))
		if _, err := far.Read(make([]byte, 1)); err == nil || isTimeout(err) {
			t.Errorf("%s: the service still holds what the device left behind: %v", what, err)
		}
	}

	phone, far, leave := visit(t, idle, every, missed, 0)
	said := make([]byte, 4)
	_ = far.SetReadDeadline(time.Now().Add(longer))
	if _, err := far.Read(said); err == nil || !isTimeout(err) {
		t.Fatalf("a quiet device lost its connection: %v", err)
	}
	if _, err := phone.Write([]byte("read")); err != nil {
		t.Fatal(err)
	}
	_ = far.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := io.ReadFull(far, said); err != nil || string(said) != "read" {
		t.Fatalf("%q, %v", said, err)
	}
	leave()
	over(far, "after silence")

	// More than fits on the way, and the device takes nothing for a while.
	phone, far, _ = visit(t, idle, every, missed, 0)
	const much = 24 << 20
	wrote := make(chan error, 1)
	_ = far.SetWriteDeadline(time.Now().Add(40 * time.Second))
	go func() { _, err := far.Write(make([]byte, much)); wrote <- err }()
	time.Sleep(longer)
	_ = phone.SetReadDeadline(time.Now().Add(40 * time.Second))
	if n, err := io.CopyN(io.Discard, phone, much); err != nil {
		t.Fatalf("a slow device lost its connection after %d bytes: %v", n, err)
	}
	if err := <-wrote; err != nil {
		t.Fatal(err)
	}

	_, far, leave = visit(t, idle, every, missed, idle+missed*every)
	leave()
	if _, err := far.Write([]byte("answer")); err != nil {
		t.Fatal(err)
	}
	over(far, "with an answer on its way")
}

// visit opens a connection from a device through a node to a service of the home network: the end of the device, the end of
// the service, and what makes the device go without a word.
func visit(t *testing.T, idle, every time.Duration, missed int, stuck time.Duration) (phone, far net.Conn, leave func()) {
	t.Helper()
	a, b := newOverlayNode(t, "100.64.0.73/10"), newOverlayNode(t, "100.64.0.74/10")
	service, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = service.Close() })
	ma, mb := managerFor(t, a), managerFor(t, b)
	lan := newLANShares([]netip.Prefix{netip.MustParsePrefix("192.168.1.0/24")}, a.dev.LocalAddr(), a.dev.Listen, ma.lanAdmits)
	lan.dial = func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, service.Addr().String())
	}
	lan.ask = func(c net.Conn, hostPort uint16) {
		if hostPort != 445 || !dataplane.EndWhenGone(c, idle, every, missed, stuck) {
			t.Errorf("the question for port %d is not taken", hostPort)
		}
	}
	t.Cleanup(lan.close)
	ma.lan = lan
	doc := netmapFor(1, a.addr, allowAllPolicy("a", a.addr, b.addr), b.peerEntry("b"))
	doc.Self.LANShares = []control.LANShare{{Port: 4450, Host: "192.168.1.50", HostPort: 445}}
	if err := ma.Apply(doc, time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := mb.Apply(netmapFor(1, b.addr, allowAllPolicy("b", b.addr, a.addr), a.peerEntry("a")), time.Now()); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	phone, err = b.dev.DialContext(ctx, "tcp", net.JoinHostPort(a.addr.String(), "4450"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := phone.Write([]byte("open")); err != nil {
		t.Fatal(err)
	}
	// The node also looks whether the service answers, so the first connection may not be the phone's.
	for {
		_ = service.(*net.TCPListener).SetDeadline(time.Now().Add(10 * time.Second))
		c, err := service.Accept()
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = c.Close() })
		_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
		if _, err := io.ReadFull(c, make([]byte, 4)); err == nil {
			return phone, c, func() { b.dev.Close() }
		}
	}
}
