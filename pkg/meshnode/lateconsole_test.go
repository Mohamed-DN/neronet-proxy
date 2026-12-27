package meshnode

import (
	"bufio"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.zx2c4.com/wireguard/conn"
	stock "golang.zx2c4.com/wireguard/device"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/crypto"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
	netstack "github.com/sovereign/proxy/v4/third_party/wireguard-netstack"
)

// lateConsole is a control plane that is away until doc is set.
type lateConsole struct {
	*httptest.Server
	cp *crypto.Keypair

	mu        sync.Mutex
	doc       *control.NetmapResponse
	noNetmap  bool   // registers nodes and cannot give them a netmap
	excludes  bool   // registers nodes and says at the netmap that this one is out of the mesh
	registers string // the address it registers nodes with, when not the one of doc
	enrols    int
	beats     int
	refused   int // how often somebody asked while it was away
}

func newLateConsole(t *testing.T) *lateConsole {
	t.Helper()
	cp, err := crypto.GenerateKeypair()
	if err != nil {
		t.Fatal(err)
	}
	s := &lateConsole{cp: cp}
	s.Server = httptest.NewServer(http.HandlerFunc(s.serve))
	t.Cleanup(s.Close)
	return s
}

func (s *lateConsole) serve(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	answer := func(v any) { _ = json.NewEncoder(w).Encode(v) }
	if s.doc == nil {
		s.refused++
		w.WriteHeader(503)
		return
	}
	switch r.URL.Path {
	case "/v4/control/challenge":
		answer(control.ChallengeResponse{Nonce: hex.EncodeToString(make([]byte, 32)), ControlPlanePubHex: hex.EncodeToString(s.cp.PublicKey[:])})
	case "/v4/control/register":
		s.enrols++
		address := s.doc.Self.OverlayIPv4
		if s.registers != "" {
			address = s.registers
		}
		answer(control.RegisterResponse{AssignedNodeID: "n1", OverlayIPv4: address, OverlayIPv6: s.doc.Self.OverlayIPv6, Credential: "nnt1_x"})
	case "/v4/control/heartbeat":
		s.beats++
		answer(control.HeartbeatResponse{Acknowledged: true, NetmapVersion: s.doc.Version})
	case "/v4/control/netmap":
		if s.excludes {
			w.WriteHeader(403)
			answer(map[string]string{"error": "node_excluded", "code": "node_excluded"})
			return
		}
		if s.noNetmap {
			w.WriteHeader(503)
			return
		}
		answer(s.doc)
	default:
		w.WriteHeader(404)
	}
}

func (s *lateConsole) serves(doc *control.NetmapResponse) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.doc = doc
}

func (s *lateConsole) beaten() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.beats
}

func (s *lateConsole) enrolled() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.enrols
}

// lateNode is the home server's node after a power cut: a stored document, a phone in it, and no console.
type lateNode struct {
	dir   string
	keys  *crypto.Keypair
	port  uint16
	proxy string // where it takes HTTP CONNECT
	phone *crypto.Keypair
	every time.Duration // between two beats
}

const phonePSK = "4242424242424242424242424242424242424242424242424242424242424242"

func newLateNode(t *testing.T) *lateNode {
	t.Helper()
	n := &lateNode{dir: t.TempDir(), every: 20 * time.Millisecond}
	var err error
	if n.keys, err = loadOrCreateIdentity(filepath.Join(n.dir, "node.key")); err != nil {
		t.Fatal(err)
	}
	if n.phone, err = crypto.GenerateKeypair(); err != nil {
		t.Fatal(err)
	}
	c, err := net.ListenUDP("udp", nil)
	if err != nil {
		t.Fatal(err)
	}
	n.port = uint16(c.LocalAddr().(*net.UDPAddr).Port)
	_ = c.Close()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	n.proxy = ln.Addr().String()
	_ = ln.Close()
	storeDocument(t, n.dir, persistedNetmap{FetchedAtUnix: time.Now().Unix(), Netmap: n.document(4, "100.64.0.2")})
	return n
}

// document is a netmap with the phone in it.
func (n *lateNode) document(version uint64, self string) *control.NetmapResponse {
	at, phone := netip.MustParseAddr(self), netip.MustParseAddr("100.64.0.9")
	doc := netmapFor(version, at, allowAllPolicy("n1", at, phone), control.NetmapPeer{
		NodeID: "phone", Profile: true, PublicKeyHex: hex.EncodeToString(n.phone.PublicKey[:]), PresharedKeyHex: phonePSK,
		AllowedIPs: []string{"100.64.0.9/32"}, ACL: allowAllPolicy("phone", phone, at),
	})
	doc.Self.OverlayIPv6 = "fd7a:115c:a1e0::2"
	return doc
}

func (n *lateNode) withoutPhone(version uint64) *control.NetmapResponse {
	doc := n.document(version, "100.64.0.2")
	doc.Peers, doc.RevokedKeys = nil, []string{hex.EncodeToString(n.phone.PublicKey[:])}
	return doc
}

func (n *lateNode) params(s *lateConsole) Params {
	return Params{
		ControlURL: s.URL, IdentityPath: filepath.Join(n.dir, "node.key"), WGListenPort: n.port, HTTPAddr: n.proxy,
		DataplaneMode: string(dataplane.ModeNetstack), beatEvery: n.every,
	}
}

// run is the node as the binary runs it, until the test ends.
func (n *lateNode) run(t *testing.T, s *lateConsole) {
	t.Helper()
	stop, ended := make(chan os.Signal, 1), make(chan error, 1)
	go func() { ended <- runUntil(func() <-chan os.Signal { return stop }, n.params(s)) }()
	t.Cleanup(func() {
		stop <- os.Interrupt
		if err := <-ended; err != nil {
			t.Error(err)
		}
	})
}

// startPhone is the phone with the plain WireGuard app, an unmodified wireguard-go, whose own app keeps sending to the
// node. It answers TCP on port 9999 with what it is sent, and first with the address the node has for it.
func (n *lateNode) startPhone(t *testing.T) (disconnect func()) {
	t.Helper()
	dev, stack, err := netstack.CreateNetTUN([]netip.Addr{netip.MustParseAddr("100.64.0.9")}, nil, 1280)
	if err != nil {
		t.Fatal(err)
	}
	wg := stock.NewDevice(dev, conn.NewStdNetBind(), stock.NewLogger(stock.LogLevelSilent, ""))
	disconnect = sync.OnceFunc(wg.Close)
	t.Cleanup(disconnect)
	if err := wg.IpcSet(fmt.Sprintf("private_key=%x\npublic_key=%x\npreshared_key=%s\nendpoint=127.0.0.1:%d\nallowed_ip=100.64.0.0/10\n",
		n.phone.PrivateKey[:], n.keys.PublicKey[:], phonePSK, n.port)); err != nil {
		t.Fatal(err)
	}
	if err := wg.Up(); err != nil {
		t.Fatal(err)
	}
	ln, err := stack.ListenTCPAddrPort(netip.MustParseAddrPort("100.64.0.9:9999"))
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				_, _ = fmt.Fprintln(c, c.RemoteAddr().(*net.TCPAddr).IP)
				_, _ = io.Copy(c, c)
			}()
		}
	}()
	out, err := stack.DialUDPAddrPort(netip.AddrPort{}, netip.MustParseAddrPort("100.64.0.2:9999"))
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for tick := time.NewTicker(100 * time.Millisecond); t.Context().Err() == nil; <-tick.C {
			_, _ = out.Write([]byte("x"))
		}
	}()
	return disconnect
}

// stream is a TCP connection that the node holds open to the phone, asked for at the node's proxy.
type stream struct {
	net.Conn
	r    *bufio.Reader
	from string // the node's address, as the phone sees it
}

func (n *lateNode) dial() (*stream, error) {
	c, err := net.Dial("tcp", n.proxy)
	if err != nil {
		return nil, err
	}
	s := &stream{Conn: c, r: bufio.NewReader(c)}
	_ = c.SetDeadline(time.Now().Add(time.Second))
	_, err = fmt.Fprint(c, "CONNECT 100.64.0.9:9999 HTTP/1.1\r\nHost: 100.64.0.9:9999\r\n\r\n")
	for line := ""; err == nil && line != "\r\n"; {
		line, err = s.r.ReadString('\n')
		if strings.HasPrefix(line, "HTTP/") && !strings.Contains(line, " 200") {
			err = errors.New(line)
		}
	}
	if err == nil {
		s.from, err = s.r.ReadString('\n')
		s.from = strings.TrimSpace(s.from)
	}
	if err != nil {
		_ = c.Close()
		return nil, err
	}
	return s, nil
}

func (n *lateNode) dialWithin(t *testing.T, wait time.Duration) *stream {
	t.Helper()
	for end := time.Now().Add(wait); ; time.Sleep(20 * time.Millisecond) {
		s, err := n.dial()
		if err == nil {
			t.Cleanup(func() { _ = s.Close() })
			return s
		}
		if time.Now().After(end) {
			t.Fatalf("no TCP to the phone: %v", err)
		}
	}
}

// echoes sends something over the stream and waits for it to come back.
func (s *stream) echoes(wait time.Duration) error {
	_ = s.SetDeadline(time.Now().Add(wait))
	if _, err := s.Write([]byte("ping")); err != nil {
		return err
	}
	_, err := io.ReadFull(s.r, make([]byte, 4))
	return err
}

// The console of a home comes back after the gateway. A phone that is connected by then must not notice.
func TestALateConsoleDoesNotCutThePhone(t *testing.T) {
	s, n := newLateConsole(t), newLateNode(t)
	n.run(t, s)
	n.startPhone(t)
	c := n.dialWithin(t, 20*time.Second)

	s.serves(n.document(5, "100.64.0.2"))
	back := time.Now()
	var slowest time.Duration
	for time.Since(back) < 3*time.Second || s.beaten() < 5 {
		asked := time.Now()
		if err := c.echoes(2 * time.Second); err != nil {
			n.dialWithin(t, time.Minute)
			t.Fatalf("the connection died (%v), and nothing passed for %.1f s", err, time.Since(asked).Seconds())
		}
		slowest = max(slowest, time.Since(asked))
		time.Sleep(20 * time.Millisecond)
	}
	t.Logf("the slowest answer took %.3f s", slowest.Seconds())
	if stored := storedDocument(t, n.dir); stored.Netmap.Version != 5 {
		t.Fatalf("the node runs on version %d", stored.Netmap.Version)
	}
	if got := s.enrolled(); got != 1 {
		t.Errorf("registered %d times to come back once", got)
	}

	// The heartbeats drive the running data plane: a device that is removed now leaves as from any other node.
	s.serves(n.withoutPhone(6))
	eventually(t, "the removed phone to be cut off", func() bool { return c.echoes(300*time.Millisecond) != nil })
}

// A phone that was removed while the node had no console is gone as soon as there is one.
func TestALateConsoleRemovesThePhoneItNoLongerHas(t *testing.T) {
	s, n := newLateConsole(t), newLateNode(t)
	n.run(t, s)
	n.startPhone(t)
	c := n.dialWithin(t, 20*time.Second)
	s.serves(n.withoutPhone(5))
	eventually(t, "the removed phone to be cut off", func() bool { return c.echoes(300*time.Millisecond) != nil })
	eventually(t, "the document without it to be stored", func() bool { return storedDocument(t, n.dir).Netmap.Version == 5 })
	if _, err := n.dial(); err == nil {
		t.Fatal("the removed phone still answers")
	}
}

// A node that was blocked while it had no console hears so at the netmap. It must not go on with the document it stored.
func TestALateConsoleThatExcludesTheNodeEndsItsSessions(t *testing.T) {
	s, n := newLateConsole(t), newLateNode(t)
	s.excludes = true
	n.run(t, s)
	n.startPhone(t)
	c := n.dialWithin(t, 20*time.Second)
	s.serves(n.document(5, "100.64.0.2"))
	eventually(t, "the phone to be cut off", func() bool { return c.echoes(300*time.Millisecond) != nil })
	eventually(t, "the stored document to go", func() bool {
		_, err := os.Stat(netmapPathFor(filepath.Join(n.dir, "node.key")))
		return os.IsNotExist(err)
	})
	if _, err := n.dial(); err == nil {
		t.Fatal("the phone is served by a node that is out of the mesh")
	}
}

// The address is part of the device: with another one the node has to be built again.
func TestALateConsoleWithAnotherAddressStartsTheNodeOver(t *testing.T) {
	s, n := newLateConsole(t), newLateNode(t)
	n.run(t, s)
	disconnect := n.startPhone(t)
	if from := n.dialWithin(t, 20*time.Second).from; from != "100.64.0.2" {
		t.Fatalf("the node is %s", from)
	}
	s.serves(n.document(5, "100.64.0.7"))
	eventually(t, "the node to beat", func() bool { return s.beaten() > 0 })
	disconnect() // and connect again, not to wait for the phone to notice
	n.startPhone(t)
	if from := n.dialWithin(t, 20*time.Second).from; from != "100.64.0.7" {
		t.Fatalf("the node is still %s", from)
	}
}

// Whatever is not the same, or cannot be known, is left to a new start, and the running node is not touched before it.
func TestWhatDiffersStartsTheNodeOver(t *testing.T) {
	for name, change := range map[string]func(*lateConsole, *control.NetmapResponse){
		"address":               func(_ *lateConsole, d *control.NetmapResponse) { d.Self.OverlayIPv4 = "100.64.0.7" },
		"IPv6 address":          func(_ *lateConsole, d *control.NetmapResponse) { d.Self.OverlayIPv6 = "fd7a:115c:a1e0::7" },
		"no address":            func(_ *lateConsole, d *control.NetmapResponse) { d.Self.OverlayIPv4 = "" },
		"MTU":                   func(_ *lateConsole, d *control.NetmapResponse) { d.Self.MTU = 1280 },
		"port":                  func(_ *lateConsole, d *control.NetmapResponse) { d.Self.ListenPort = 51999 },
		"registered as another": func(s *lateConsole, _ *control.NetmapResponse) { s.registers = "100.64.0.7" },
		"no netmap":             func(s *lateConsole, _ *control.NetmapResponse) { s.noNetmap = true },
		"a netmap that is none": func(_ *lateConsole, d *control.NetmapResponse) { d.Peers[0].AllowedIPs = []string{"x"} },
	} {
		t.Run(strings.ReplaceAll(name, " ", "_"), func(t *testing.T) {
			s, n := newLateConsole(t), newLateNode(t)
			again := make(chan *registered, 1)
			p := n.params(s)
			p.startOver = func(r *registered) { again <- r }
			h, err := Start(t.Context(), p)
			if err != nil {
				t.Fatal(err)
			}
			defer h.Stop()
			doc := n.document(5, "100.64.0.2")
			change(s, doc)
			s.serves(doc)
			select {
			case r := <-again:
				if r == nil || r.key != n.keys.PublicKey {
					t.Fatalf("started over with %+v", r)
				}
			case <-time.After(10 * time.Second):
				t.Fatal("the node did not start over")
			}
			if m := h.netmaps.get(); m.Version() != 4 || peerCount(t, m.dev) != 1 || s.beaten() != 0 {
				t.Fatalf("version %d, %d heartbeats: the node that is about to end was changed", m.Version(), s.beaten())
			}
		})
	}
}

// Until its first beat the console shows the node as away. It holds the netmap in force, so no change asks for that beat.
func TestALateConsoleHearsTheNodeAtOnce(t *testing.T) {
	s, n := newLateConsole(t), newLateNode(t)
	n.every = 4 * time.Second
	n.run(t, s)
	eventually(t, "the node to begin without a console", func() bool {
		s.mu.Lock()
		defer s.mu.Unlock()
		return s.refused >= 2
	})
	s.serves(n.document(4, "100.64.0.2"))
	since := time.Now()
	for s.enrolled() == 0 {
		if time.Since(since) > 30*time.Second {
			t.Fatal("the node does not register")
		}
		time.Sleep(10 * time.Millisecond)
	}
	for since = time.Now(); s.beaten() == 0; time.Sleep(10 * time.Millisecond) {
		if time.Since(since) > 2*time.Second {
			t.Fatal("registered, and not a beat in two seconds")
		}
	}
	if s.enrolled() != 1 {
		t.Fatal("the node started over")
	}
}
