package mobile

import (
	"context"
	"encoding/binary"
	"errors"
	"net"
	"net/netip"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"
	"golang.zx2c4.com/wireguard/tun"

	"github.com/sovereign/proxy/v4/pkg/clientcore"
	"github.com/sovereign/proxy/v4/pkg/control"
)

// fakeTUN is an interface in memory: what the apps send is read from `in`, what the node writes is on `out`.
type fakeTUN struct {
	in     chan []byte
	out    chan []byte
	closed chan struct{}
	once   sync.Once
}

func newFakeTUN() *fakeTUN {
	return &fakeTUN{in: make(chan []byte, 16), out: make(chan []byte, 16), closed: make(chan struct{})}
}

func (f *fakeTUN) File() *os.File           { return nil }
func (f *fakeTUN) MTU() (int, error)        { return 1280, nil }
func (f *fakeTUN) Name() (string, error)    { return "fake0", nil }
func (f *fakeTUN) Events() <-chan tun.Event { return nil }
func (f *fakeTUN) BatchSize() int           { return 1 }
func (f *fakeTUN) Read(bufs [][]byte, sizes []int, offset int) (int, error) {
	select {
	case p := <-f.in:
		sizes[0] = copy(bufs[0][offset:], p)
		return 1, nil
	case <-f.closed:
		return 0, os.ErrClosed
	}
}
func (f *fakeTUN) Write(bufs [][]byte, offset int) (int, error) {
	for _, b := range bufs {
		f.out <- append([]byte(nil), b[offset:]...)
	}
	return len(bufs), nil
}
func (f *fakeTUN) Close() error { f.once.Do(func() { close(f.closed) }); return nil }

func (f *fakeTUN) isClosed() bool {
	select {
	case <-f.closed:
		return true
	default:
		return false
	}
}

func query(t *testing.T, id uint16, name string, qt dnsmessage.Type) []byte {
	t.Helper()
	n, err := dnsmessage.NewName(name)
	if err != nil {
		t.Fatal(err)
	}
	m := dnsmessage.Message{Header: dnsmessage.Header{ID: id, RecursionDesired: true}, Questions: []dnsmessage.Question{{Name: n, Type: qt, Class: dnsmessage.ClassINET}}}
	b, err := m.Pack()
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func askPacket(t *testing.T, id uint16, name string) []byte {
	return buildUDP4(netip.MustParseAddrPort("100.64.0.9:40000"), netip.AddrPortFrom(resolverAddr, 53), query(t, id, name, dnsmessage.TypeA))
}

// meshNames gives the resolver a netmap with one peer.
func meshNames(d *meshDNS) {
	d.Sink(&control.NetmapResponse{
		Self:  control.NetmapSelf{OverlayIPv4: "100.64.0.9"},
		Peers: []control.NetmapPeer{{NodeID: "node-peer", AllowedIPs: []string{"100.64.0.20/32"}, Name: "peer", DNSName: "peer.mesh"}},
		DNS:   &control.DNSConfig{MagicDNS: true, SearchDomains: []string{"mesh", "neronet"}},
	}, []control.NetmapPeer{{NodeID: "node-peer", AllowedIPs: []string{"100.64.0.20/32"}, Name: "peer", DNSName: "peer.mesh"}})
}

func answers(t *testing.T, pkt []byte) (dnsmessage.Message, netip.AddrPort, netip.AddrPort) {
	t.Helper()
	src, dst, sport, dport, payload, ok := parseUDP4(pkt)
	if !ok {
		t.Fatalf("not a UDP packet: % x", pkt)
	}
	var m dnsmessage.Message
	if err := m.Unpack(payload); err != nil {
		t.Fatal(err)
	}
	return m, netip.AddrPortFrom(src, sport), netip.AddrPortFrom(dst, dport)
}

func TestBuiltPacketsHaveValidChecksums(t *testing.T) {
	pkt := buildUDP4(netip.MustParseAddrPort("100.100.100.100:53"), netip.MustParseAddrPort("100.64.0.9:40000"), []byte("hello"))
	if checksum(pkt[:20], 0) != 0 {
		t.Error("the IP header checksum does not verify")
	}
	pseudo := uint32(0)
	for i := 12; i < 20; i += 2 {
		pseudo += uint32(binary.BigEndian.Uint16(pkt[i:]))
	}
	pseudo += 17 + uint32(len(pkt)-20)
	if checksum(pkt[20:], pseudo) != 0 {
		t.Error("the UDP checksum does not verify")
	}
	_, _, sport, dport, payload, ok := parseUDP4(pkt)
	if !ok || sport != 53 || dport != 40000 || string(payload) != "hello" {
		t.Errorf("round trip: %v %d %d %q", ok, sport, dport, payload)
	}
}

func TestParseRefusesWhatIsNotAWholeUDPDatagram(t *testing.T) {
	good := buildUDP4(netip.MustParseAddrPort("1.2.3.4:5"), netip.MustParseAddrPort("5.6.7.8:9"), []byte("x"))
	tcp := append([]byte(nil), good...)
	tcp[9] = 6
	frag := append([]byte(nil), good...)
	frag[6] = 0x20 // more fragments
	for name, p := range map[string][]byte{"short": good[:20], "tcp": tcp, "fragment": frag, "v6": append([]byte{0x60}, good[1:]...), "empty": nil} {
		if _, _, _, _, _, ok := parseUDP4(p); ok {
			t.Errorf("%s was taken for a UDP datagram", name)
		}
	}
}

func TestAMeshNameIsAnsweredHereAndAnUnknownOneIsRefused(t *testing.T) {
	d := newMeshDNS()
	meshNames(d)
	var got [][]byte
	write := func(p []byte) { got = append(got, p) }
	if !d.handle(askPacket(t, 7, "peer.mesh."), write) || len(got) != 1 {
		t.Fatalf("the query was not answered: %d", len(got))
	}
	m, from, to := answers(t, got[0])
	if from != netip.MustParseAddrPort("100.100.100.100:53") || to != netip.MustParseAddrPort("100.64.0.9:40000") {
		t.Errorf("the answer goes %v -> %v", from, to)
	}
	if m.ID != 7 || len(m.Answers) != 1 {
		t.Fatalf("answer: %+v", m)
	}
	if a, ok := m.Answers[0].Body.(*dnsmessage.AResource); !ok || netip.AddrFrom4(a.A) != netip.MustParseAddr("100.64.0.20") {
		t.Errorf("the name resolved to %v", m.Answers[0].Body)
	}
	got = nil
	d.handle(askPacket(t, 8, "ghost.mesh."), write)
	m, _, _ = answers(t, got[0])
	if m.RCode != dnsmessage.RCodeNameError {
		t.Errorf("an unknown mesh name got rcode %v, want NXDOMAIN (and no upstream is asked: none is set)", m.RCode)
	}
}

func TestOtherNamesGoToTheResolverOfTheNetworkAndNothingElseDoes(t *testing.T) {
	up, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer up.Close()
	asked := make(chan string, 4)
	go func() {
		buf := make([]byte, 512)
		for {
			n, from, err := up.ReadFrom(buf)
			if err != nil {
				return
			}
			var q dnsmessage.Message
			if q.Unpack(buf[:n]) != nil || len(q.Questions) == 0 {
				continue
			}
			asked <- q.Questions[0].Name.String()
			r := dnsmessage.Message{Header: dnsmessage.Header{ID: q.ID, Response: true}, Questions: q.Questions,
				Answers: []dnsmessage.Resource{{Header: dnsmessage.ResourceHeader{Name: q.Questions[0].Name, Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET, TTL: 30}, Body: &dnsmessage.AResource{A: [4]byte{203, 0, 113, 7}}}}}
			out, _ := r.Pack()
			_, _ = up.WriteTo(out, from)
		}
	}()
	d := newMeshDNS()
	meshNames(d)
	d.SetUpstream([]string{up.LocalAddr().String()})
	got := make(chan []byte, 2)
	if !d.handle(askPacket(t, 21, "example.org."), func(p []byte) { got <- p }) {
		t.Fatal("the query was not taken")
	}
	select {
	case p := <-got:
		m, _, _ := answers(t, p)
		if m.ID != 21 || len(m.Answers) != 1 {
			t.Errorf("relayed answer: %+v", m)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no answer from the relayed query")
	}
	if name := <-asked; name != "example.org." {
		t.Errorf("upstream asked for %q", name)
	}
	// A mesh name never reaches the network's resolver.
	d.handle(askPacket(t, 22, "ghost.mesh."), func(p []byte) { got <- p })
	<-got
	select {
	case n := <-asked:
		t.Errorf("a mesh name was relayed to the network: %s", n)
	case <-time.After(300 * time.Millisecond):
	}
}

func TestWithNoReachableResolverTheAnswerIsServfail(t *testing.T) {
	d := newMeshDNS()
	d.SetUpstream([]string{"127.0.0.1:1"})
	got := make(chan []byte, 1)
	d.handle(askPacket(t, 31, "example.org."), func(p []byte) { got <- p })
	select {
	case p := <-got:
		if m, _, _ := answers(t, p); m.ID != 31 || m.RCode != dnsmessage.RCodeServerFailure {
			t.Errorf("answer: %+v", m)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no answer at all")
	}
}

func TestWithAnExitTheQueryGoesOnThroughTheTunnel(t *testing.T) {
	d := newMeshDNS()
	meshNames(d)
	d.SetExit(true)
	if d.handle(askPacket(t, 1, "example.org."), func([]byte) { t.Error("answered here, around the exit") }) {
		t.Error("with an exit the query must go through the tunnel to the exit's resolver")
	}
	d.SetExit(false)
	if !d.handle(askPacket(t, 1, "peer.mesh."), func([]byte) {}) {
		t.Error("without an exit the query is answered here")
	}
}

// The node takes the exit away: the phone's interface still carries everything, and no name is asked beside it.
func TestAnExitThatIsTakenAwayOpensNothingOnThePhone(t *testing.T) {
	d := newMeshDNS()
	d.dial = func(context.Context, string, string) (net.Conn, error) {
		t.Error("a resolver outside the tunnel was asked")
		return nil, errors.New("no")
	}
	d.SetUpstream([]string{"192.0.2.53"})
	tun := newFakeTUN()
	host := newHostTUN(tun, 1280, d)
	defer func() { _ = host.Close() }()
	d.SetExit(true)
	d.Sink(&control.NetmapResponse{}, nil)
	d.Sink(nil, nil)
	if d.handle(askPacket(t, 1, "example.org."), func([]byte) { t.Error("answered here") }) {
		t.Error("the query was taken out of the tunnel")
	}
	if !host.Alive() || tun.isClosed() {
		t.Error("the interface is gone, and with it what keeps the traffic in")
	}
}

func TestOnlyQueriesToTheResolverAreTaken(t *testing.T) {
	d := newMeshDNS()
	other := buildUDP4(netip.MustParseAddrPort("100.64.0.9:40000"), netip.MustParseAddrPort("100.64.0.20:53"), query(t, 1, "peer.mesh.", dnsmessage.TypeA))
	if d.handle(other, func([]byte) { t.Error("answered a query to another host") }) {
		t.Error("a query to a peer's own port 53 was taken")
	}
	wrongPort := buildUDP4(netip.MustParseAddrPort("100.64.0.9:40000"), netip.AddrPortFrom(resolverAddr, 5353), []byte{1, 2, 3})
	if d.handle(wrongPort, func([]byte) {}) {
		t.Error("a datagram to another port of the resolver was taken")
	}
}

func TestTruncatedWhenTheAnswerDoesNotFitOnePacket(t *testing.T) {
	d := newMeshDNS()
	d.maxAnswer.Store(40)
	big := make([]byte, 100)
	big[0], big[1] = 0xab, 0xcd
	cut := d.fit(big)
	if len(cut) != 12 || cut[2]&0x02 == 0 || cut[0] != 0xab {
		t.Errorf("fit: % x", cut)
	}
	if got := d.fit(big[:30]); len(got) != 30 {
		t.Error("an answer that fits was cut")
	}
}

func TestTheInterfaceOutlivesAnySessionOfTheNode(t *testing.T) {
	dev := newFakeTUN()
	d := newMeshDNS()
	meshNames(d)
	closedByItself := make(chan struct{}, 1)
	h := newHostTUN(dev, 1280, d)
	h.start(func() { closedByItself <- struct{}{} })
	defer h.Close()

	s1, err := h.Session()
	if err != nil {
		t.Fatal(err)
	}
	app := buildUDP4(netip.MustParseAddrPort("100.64.0.9:40000"), netip.MustParseAddrPort("100.64.0.20:9999"), []byte("through the tunnel"))
	dev.in <- app
	buf := [][]byte{make([]byte, 2048)}
	sizes := []int{0}
	if n, err := s1.Read(buf, sizes, 16); err != nil || n != 1 || string(buf[0][16+28:16+sizes[0]]) != "through the tunnel" {
		t.Fatalf("the node's session did not get the packet: %d %v", n, err)
	}
	// A mesh DNS query never reaches the node: it is answered into the interface.
	dev.in <- askPacket(t, 5, "peer.mesh.")
	select {
	case p := <-dev.out:
		if m, _, _ := answers(t, p); m.ID != 5 || len(m.Answers) != 1 {
			t.Errorf("the answer in the interface: %+v", m)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("the DNS answer was not written to the interface")
	}
	// The node stops (the connection order moves to the next method): the interface stays, and the next session reads.
	_ = s1.Close()
	if _, err := s1.Read(buf, sizes, 16); err != os.ErrClosed {
		t.Errorf("a closed session read: %v", err)
	}
	if dev.isClosed() {
		t.Fatal("closing a session closed the interface")
	}
	s2, err := h.Session()
	if err != nil {
		t.Fatal(err)
	}
	dev.in <- app
	if n, err := s2.Read(buf, sizes, 16); err != nil || n != 1 {
		t.Fatalf("the second session did not get the packet: %d %v", n, err)
	}
	// Closing the host closes the interface and ends the session.
	_ = h.Close()
	if !dev.isClosed() {
		t.Error("the interface was not closed")
	}
	if _, err := s2.Read(buf, sizes, 16); err != os.ErrClosed {
		t.Errorf("a session of a closed interface read: %v", err)
	}
	select {
	case <-closedByItself:
		t.Error("a close by the app was reported as the system taking the VPN away")
	case <-time.After(200 * time.Millisecond):
	}
}

func TestTheSystemTakingTheVPNAwayIsReported(t *testing.T) {
	dev := newFakeTUN()
	h := newHostTUN(dev, 1280, newMeshDNS())
	told := make(chan struct{}, 1)
	h.start(func() { told <- struct{}{} })
	_ = dev.Close() // the descriptor ends under the reader, as when another VPN app takes over
	select {
	case <-told:
	case <-time.After(3 * time.Second):
		t.Fatal("the end of the interface was not reported")
	}
	if h.Alive() {
		t.Error("a dead interface is alive")
	}
	if _, err := h.Session(); err != nil {
		// A session of a dead interface is still handed out; its reads end at once.
		t.Logf("session: %v", err)
	}
}

func TestStatusSaysUdpOrRelayOnlyWhileConnected(t *testing.T) {
	st := statusOf(clientcore.State{Phase: clientcore.PhaseConnected, Method: clientcore.MethodWireGuard, Overlay: "100.64.3.9", NodeID: "n", Account: "a"})
	if !st.Connected || st.Method != "udp" || st.MeshPrefix != "100.64.0.0/10" {
		t.Errorf("udp: %+v", st)
	}
	if st := statusOf(clientcore.State{Phase: clientcore.PhaseConnected, Method: clientcore.MethodWireGuardWSS, TransportUnverified: true}); st.Method != "relay" || !st.Unverified {
		t.Errorf("relay: %+v", st)
	}
	if st := statusOf(clientcore.State{Phase: clientcore.PhaseDisconnected, Method: clientcore.MethodWireGuard, Overlay: "100.64.3.9"}); st.Connected || st.Method != "" {
		t.Errorf("disconnected still says a method: %+v", st)
	}
	if st := statusOf(clientcore.State{Phase: clientcore.PhaseSigningIn, UserCode: "ABCD-EFGH", VerifyPath: "https://console.example/app?code=ABCD-EFGH"}); st.UserCode != "ABCD-EFGH" || !strings.Contains(st.VerifyURL, "ABCD-EFGH") || st.MeshPrefix != "" {
		t.Errorf("signing in: %+v", st)
	}
}

func TestANodeOpensSignedOutAndRefusesWhatNeedsASignIn(t *testing.T) {
	if _, err := NewNode("", "http://127.0.0.1:1", "", "x", nil); err == nil {
		t.Error("no state directory was accepted")
	}
	if _, err := NewNode(t.TempDir(), "http://console.example.com", "", "x", nil); err == nil {
		t.Error("plain http to a console that is not this machine was accepted")
	}
	n, err := NewNode(t.TempDir(), "http://127.0.0.1:1", "", "Test phone", []byte("a secret the app keeps"))
	if err != nil {
		t.Fatal(err)
	}
	defer n.Close()
	if st := n.Status(); st.Phase != "signed_out" || st.Connected || st.Overlay != "" {
		t.Errorf("a new installation: %+v", st)
	}
	if _, err := n.ListExits(); err == nil {
		t.Error("exits listed while signed out")
	}
	if err := n.ChooseExit("somewhere"); err == nil {
		t.Error("an exit was chosen while signed out")
	}
	// The console is not there: the sign-in fails in words, and the state says so.
	if err := n.SignIn(); err == nil {
		t.Error("a sign-in against nothing succeeded")
	}
	if st := n.Status(); st.Phase != "failed" || st.Message == "" {
		t.Errorf("after the failed sign-in: %+v", st)
	}
	if err := n.Stop(); err != nil {
		t.Errorf("Stop with nothing running: %v", err)
	}
	if err := n.startOn(newFakeTUN(), 1280, false); err == nil {
		t.Error("the node started while signed out")
	}
}

func TestTheStateSurvivesAReopenAndAnotherSecretCannotReadIt(t *testing.T) {
	dir := t.TempDir()
	a, err := NewNode(dir, "http://127.0.0.1:1", "", "p", []byte("secret one"))
	if err != nil {
		t.Fatal(err)
	}
	pubA := a.core.PublicKeyHex()
	a.Close()
	b, err := NewNode(dir, "http://127.0.0.1:1", "", "p", []byte("secret one"))
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	if b.core.PublicKeyHex() != pubA {
		t.Error("the installation key changed on reopen")
	}
	if _, err := NewNode(dir, "http://127.0.0.1:1", "", "p", []byte("secret two")); err == nil {
		t.Error("a different secret opened the key store")
	}
}

func TestACAGivenAsTextIsKept(t *testing.T) {
	if _, err := NewNode(t.TempDir(), "https://console.example.com", "not a pem", "p", nil); err == nil {
		t.Error("garbage was accepted as the console CA")
	}
}

func TestThePhonesModelBecomesANameTheConsoleTakes(t *testing.T) {
	for in, want := range map[string]string{
		"Pixel 8 Pro":           "Pixel 8 Pro",
		"sdk_gphone64_x86_64":   "sdk_gphone64_x86_64",
		"Foo+ 5G/EU":            "Foo 5G EU",
		"":                      "Android",
		"+++":                   "Android",
		strings.Repeat("a", 80): strings.Repeat("a", 64),
		"Tablet è über":         "Tablet è über",
	} {
		got := cleanDeviceName(in)
		if got != want {
			t.Errorf("%q -> %q, want %q", in, got, want)
		}
		if err := (clientcore.StartRequest{Platform: "android", DeviceName: got, PublicKeyHex: strings.Repeat("0", 64), SigningKeyHex: strings.Repeat("0", 64)}).Validate(); err != nil {
			t.Errorf("%q: the console would refuse %q: %v", in, got, err)
		}
	}
}
