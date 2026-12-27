package dataplane

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/crypto"
	"github.com/sovereign/proxy/v4/pkg/transport"
	netstack "github.com/sovereign/proxy/v4/third_party/wireguard-netstack"
	"golang.zx2c4.com/wireguard/conn"
	stock "golang.zx2c4.com/wireguard/device"
)

// Hybrid handshakes (ADR 0050), on the real engine over real sockets.

const (
	classicalInitiation, classicalResponse = 148, 92
	hybridInitiation, hybridResponse       = 1348, 1196
)

// tap is a UDP relay between two nodes that counts what it sees of the handshake: the same view
// somebody recording the traffic would have.
type tap struct {
	conn *net.UDPConn
	mu   sync.Mutex
	seen map[string]int // "<type>/<size>" of handshake messages
	sent map[int]uint64 // bytes by the port they came from
	most map[int]int    // the largest datagram by the port it came from
}

func newTap(t *testing.T, a, b uint16) *tap {
	t.Helper()
	c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	w := &tap{conn: c, seen: map[string]int{}, sent: map[int]uint64{}, most: map[int]int{}}
	go func() {
		buf := make([]byte, 65535)
		for {
			n, from, err := c.ReadFromUDP(buf)
			if err != nil {
				return
			}
			w.mu.Lock()
			w.sent[from.Port] += uint64(n)
			w.most[from.Port] = max(w.most[from.Port], n)
			w.mu.Unlock()
			if n > 0 && (buf[0] == 1 || buf[0] == 2) {
				w.mu.Lock()
				w.seen[fmt.Sprintf("%d/%d", buf[0], n)]++
				w.mu.Unlock()
			}
			to := b
			if from.Port == int(b) {
				to = a
			}
			_, _ = c.WriteToUDP(buf[:n], &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: int(to)})
		}
	}()
	return w
}

func (w *tap) count(typ, size int) int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.seen[fmt.Sprintf("%d/%d", typ, size)]
}

func (w *tap) entry(n *testNode, hybrid bool) Peer {
	p := n.peerEntry()
	p.Endpoint = w.conn.LocalAddr().String()
	p.Hybrid = hybrid
	return p
}

func tappedPair(t *testing.T, aHybrid, bHybrid bool) (*testNode, *testNode, *tap) {
	t.Helper()
	a, b := newTestNode(t, "100.64.0.1/10", nil), newTestNode(t, "100.64.0.2/10", nil)
	w := newTap(t, a.port, b.port)
	if err := a.dev.SetPeers([]Peer{w.entry(b, aHybrid)}); err != nil {
		t.Fatal(err)
	}
	if err := b.dev.SetPeers([]Peer{w.entry(a, bHybrid)}); err != nil {
		t.Fatal(err)
	}
	for _, n := range []*testNode{a, b} {
		echo, err := ListenEcho(n.dev, 9999, nil)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = echo.Close() })
	}
	return a, b, w
}

func hybridSession(t *testing.T, n *testNode) (hybrid, handshaken bool) {
	t.Helper()
	peers, err := n.dev.Peers()
	if err != nil || len(peers) != 1 {
		t.Fatalf("peers = %+v, %v", peers, err)
	}
	return peers[0].HybridSession, !peers[0].LastHandshake.IsZero()
}

func TestBothEndsHybridExchangeMLKEMOnTheWire(t *testing.T) {
	t.Parallel()
	a, b, w := tappedPair(t, true, true)
	if err := echoOnce(t, a.dev, "100.64.0.2:9999", 15*time.Second); err != nil {
		t.Fatalf("no TCP over a hybrid tunnel: %v", err)
	}
	if w.count(1, hybridInitiation) == 0 || w.count(2, hybridResponse) == 0 {
		t.Fatalf("no hybrid handshake crossed the wire: %v", w.seen)
	}
	if w.count(1, classicalInitiation)+w.count(2, classicalResponse) != 0 {
		t.Fatalf("a classical handshake crossed the wire: %v", w.seen)
	}
	for _, n := range []*testNode{a, b} {
		if hybrid, _ := hybridSession(t, n); !hybrid {
			t.Fatal("the device does not report the session as hybrid")
		}
	}
}

// Usage figures come from these counters, so they are held against what crossed the wire.
func TestSentBytesAreTheBytesOnTheWire(t *testing.T) {
	t.Parallel()
	a, _, w := tappedPair(t, true, true)
	if err := echoOnce(t, a.dev, "100.64.0.2:9999", 15*time.Second); err != nil {
		t.Fatal(err)
	}
	var counted, seen uint64
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		peers, err := a.dev.Peers()
		if err != nil || len(peers) != 1 {
			t.Fatalf("peers = %+v, %v", peers, err)
		}
		w.mu.Lock()
		counted, seen = peers[0].TxBytes, w.sent[int(a.port)]
		w.mu.Unlock()
		if counted == seen {
			return
		}
	}
	t.Fatalf("%d bytes counted, %d on the wire", counted, seen)
}

func TestBothEndsClassicalStillConnectAndSaySo(t *testing.T) {
	t.Parallel()
	a, _, w := tappedPair(t, false, false)
	if err := echoOnce(t, a.dev, "100.64.0.2:9999", 15*time.Second); err != nil {
		t.Fatal(err)
	}
	if w.count(1, classicalInitiation) == 0 || w.count(1, hybridInitiation) != 0 {
		t.Fatalf("handshakes on the wire: %v", w.seen)
	}
	if hybrid, up := hybridSession(t, a); hybrid || !up {
		t.Fatalf("hybrid = %v, up = %v; a classical session must not be called hybrid", hybrid, up)
	}
}

// The property "required" rests on: an end that wants hybrid never ends up in a classical session.
func TestAHybridEndNeverAcceptsAClassicalSession(t *testing.T) {
	t.Parallel()
	a, b, w := tappedPair(t, false, true)
	if err := echoOnce(t, a.dev, "100.64.0.2:9999", 7*time.Second); err == nil {
		t.Fatal("traffic crossed from a classical to a hybrid end")
	}
	if w.count(1, classicalInitiation) == 0 {
		t.Fatal("nobody tried: the test proves nothing")
	}
	if n := w.count(2, classicalResponse) + w.count(2, hybridResponse); n != 0 {
		t.Fatalf("%d classical initiation(s) were answered: %v", n, w.seen)
	}
	for _, n := range []*testNode{a, b} {
		if _, up := hybridSession(t, n); up {
			t.Fatal("a session was established")
		}
	}
}

// Two ends hear of each other's ability seconds apart. A device that has just joined or been updated
// asks for hybrid while its peer still has the older netmap: the peer answers in kind instead of
// leaving it without a tunnel until the next heartbeat.
func TestAnEndThatHasNotHeardYetAnswersAHybridHandshake(t *testing.T) {
	t.Parallel()
	a, b, w := tappedPair(t, true, false)
	if err := echoOnce(t, a.dev, "100.64.0.2:9999", 4*time.Second); err != nil {
		t.Fatalf("no tunnel while the peer has the older netmap: %v (%v)", err, w.seen)
	}
	if w.count(1, classicalInitiation)+w.count(2, classicalResponse) != 0 {
		t.Fatalf("a classical handshake crossed the wire: %v", w.seen)
	}
	for _, n := range []*testNode{a, b} {
		if hybrid, up := hybridSession(t, n); !hybrid || !up {
			t.Fatalf("hybrid = %v, up = %v", hybrid, up)
		}
	}
}

// Two nodes learn that they can both do hybrid from two heartbeats, seconds apart. The session they
// have must carry traffic through that gap, and the next one must be hybrid.
func TestASessionSurvivesTheSwitchToHybrid(t *testing.T) {
	t.Parallel()
	a, b, w := tappedPair(t, false, false)
	echo := func(when string) {
		t.Helper()
		if err := echoOnce(t, a.dev, "100.64.0.2:9999", 15*time.Second); err != nil {
			t.Fatalf("%s: %v", when, err)
		}
	}
	echo("classical")
	if err := a.dev.SetPeers([]Peer{w.entry(b, true)}); err != nil {
		t.Fatal(err)
	}
	echo("only one end switched")
	if err := b.dev.SetPeers([]Peer{w.entry(a, true)}); err != nil {
		t.Fatal(err)
	}
	echo("both ends switched")
	if hybrid, _ := hybridSession(t, a); hybrid {
		t.Fatal("the classical session is reported as hybrid before a new handshake")
	}
	// The engine renews a session after two minutes; a removed and re-added peer does it now.
	for _, n := range []*testNode{a, b} {
		if err := n.dev.SetPeers(nil); err != nil {
			t.Fatal(err)
		}
	}
	if err := b.dev.SetPeers([]Peer{w.entry(a, true)}); err != nil {
		t.Fatal(err)
	}
	if err := a.dev.SetPeers([]Peer{w.entry(b, true)}); err != nil {
		t.Fatal(err)
	}
	echo("new handshake")
	if hybrid, _ := hybridSession(t, a); !hybrid {
		t.Fatal("the new session is not hybrid")
	}
}

// The pre-shared key stays a layer of its own under the hybrid handshake.
func TestAHybridHandshakeStillNeedsThePresharedKey(t *testing.T) {
	t.Parallel()
	a, b, w := tappedPair(t, true, true)
	key := func(n *testNode) string { return hex.EncodeToString(n.keys.PublicKey[:]) }
	if err := a.dev.UpdatePeerPSK(key(b), strings.Repeat("ab", 32)); err != nil {
		t.Fatal(err)
	}
	if err := echoOnce(t, a.dev, "100.64.0.2:9999", 4*time.Second); err == nil {
		t.Fatal("the tunnel came up although only one end has the pre-shared key")
	}
	// The answering end derives keys as soon as it answers. Until the other end has used them there
	// is no session, and none may be reported.
	if w.count(2, hybridResponse) == 0 {
		t.Fatal("nobody answered: the next check proves nothing")
	}
	for _, n := range []*testNode{a, b} {
		if hybrid, up := hybridSession(t, n); hybrid || up {
			t.Fatalf("hybrid = %v, up = %v with keys that do not match", hybrid, up)
		}
	}
	if err := b.dev.UpdatePeerPSK(key(a), strings.Repeat("ab", 32)); err != nil {
		t.Fatal(err)
	}
	if err := echoOnce(t, a.dev, "100.64.0.2:9999", 15*time.Second); err != nil {
		t.Fatalf("both ends have the key and nothing passes: %v", err)
	}
}

// A netmap can withdraw the flag, for example when a node goes back to an older version. The peers
// are the same ones, so the change has to reach them where they are.
func TestALivePeerGoesBackToClassical(t *testing.T) {
	t.Parallel()
	a, b, w := tappedPair(t, true, true)
	if err := echoOnce(t, a.dev, "100.64.0.2:9999", 15*time.Second); err != nil {
		t.Fatal(err)
	}
	if err := a.dev.SetPeers([]Peer{w.entry(b, false)}); err != nil {
		t.Fatal(err)
	}
	if err := b.dev.SetPeers([]Peer{w.entry(a, false)}); err != nil {
		t.Fatal(err)
	}
	for _, n := range []*testNode{a, b} {
		peers, err := n.dev.Peers()
		if err != nil || len(peers) != 1 || peers[0].Hybrid {
			t.Fatalf("peers = %+v, %v; the flag was withdrawn", peers, err)
		}
		if !peers[0].HybridSession {
			t.Fatal("the session of before is still the hybrid one")
		}
	}
	// Down and up drops the sessions and keeps the peers.
	for _, n := range []*testNode{a, b} {
		if err := n.dev.wg.Down(); err != nil {
			t.Fatal(err)
		}
		if peers, _ := n.dev.Peers(); !peers[0].HybridSession {
			t.Fatal("the last completed handshake was hybrid, whatever happened since")
		}
		if err := n.dev.wg.Up(); err != nil {
			t.Fatal(err)
		}
	}
	if err := echoOnce(t, a.dev, "100.64.0.2:9999", 15*time.Second); err != nil {
		t.Fatalf("after going back to classical: %v", err)
	}
	if w.count(2, classicalResponse) == 0 {
		t.Fatalf("no classical handshake crossed the wire: %v", w.seen)
	}
	if hybrid, _ := hybridSession(t, a); hybrid {
		t.Fatal("a classical session is reported as hybrid")
	}
}

// The device applies a request line by line and stops at the first bad one, so a refused peer set can
// leave a peer behind. A key installed afterwards must not turn it into a classical peer.
func TestARefusedPeerSetLeavesNoClassicalPeerBehind(t *testing.T) {
	n := newTestNode(t, "100.64.0.1/10", nil)
	keep := Peer{PublicKey: strings.Repeat("11", 32), Hybrid: true, AllowedIPs: []netip.Prefix{netip.MustParsePrefix("100.64.0.9/32")}}
	added := Peer{PublicKey: strings.Repeat("22", 32), Hybrid: true, AllowedIPs: []netip.Prefix{netip.MustParsePrefix("100.64.0.8/32")}}
	if err := n.dev.SetPeers([]Peer{keep}); err != nil {
		t.Fatal(err)
	}
	psk := strings.Repeat("ab", 32)
	check := func(when string, want int) {
		t.Helper()
		peers, err := n.dev.Peers()
		if err != nil || len(peers) != want {
			t.Fatalf("%s: %d peer(s), %v; want %d", when, len(peers), err, want)
		}
		for _, p := range peers {
			if !p.Hybrid {
				t.Fatalf("%s: peer %.8s is classical", when, p.PublicKey)
			}
		}
	}
	// The set removes the first peer and fails in the middle of the second.
	n.dev.ipcSet = func(req string) error {
		return n.dev.wg.IpcSet(strings.Replace(req, "replace_allowed_ips=true", "allowed_ip=nonsense", 1))
	}
	if err := n.dev.SetPeers([]Peer{added}); err == nil {
		t.Fatal("the device accepted nonsense")
	}
	n.dev.ipcSet = nil
	check("after the failure", 1)
	if err := n.dev.UpdatePeerPSK(keep.PublicKey, psk); !errors.Is(err, ErrUnknownPeer) {
		t.Fatalf("a key for the removed peer: %v", err)
	}
	if err := n.dev.UpdatePeerPSK(added.PublicKey, psk); err != nil {
		t.Fatal(err)
	}
	check("after a key", 1)
	if err := n.dev.SetPeers([]Peer{keep}); err != nil {
		t.Fatal(err)
	}
	check("after the next good set", 1)
	// The engine itself forgot a peer this layer still counts.
	if err := n.dev.wg.IpcSet("public_key=" + keep.PublicKey + "\nremove=true\n"); err != nil {
		t.Fatal(err)
	}
	_ = n.dev.UpdatePeerPSK(keep.PublicKey, psk)
	check("a key for a peer the engine does not have", 0)
}

func TestAProfileDeviceCannotBeHybrid(t *testing.T) {
	n := newTestNode(t, "100.64.0.1/10", nil)
	p := Peer{PublicKey: strings.Repeat("11", 32), AllowedIPs: []netip.Prefix{netip.MustParsePrefix("100.64.0.9/32")}, Profile: true, Hybrid: true}
	if err := n.dev.SetPeers([]Peer{p}); err == nil {
		t.Fatal("a stock WireGuard client was configured for a handshake it does not have")
	}
}

// stockClient is an unmodified wireguard-go: what a phone's WireGuard app and a NeroNet node
// from before ADR 0050 run.
func stockClient(t *testing.T, server *testNode) (*crypto.Keypair, *stock.Device, *netstack.Net) {
	t.Helper()
	keys, err := crypto.GenerateKeypair()
	if err != nil {
		t.Fatal(err)
	}
	dev, stack, err := netstack.CreateNetTUN([]netip.Addr{netip.MustParseAddr("100.64.0.9")}, nil, 1280)
	if err != nil {
		t.Fatal(err)
	}
	wg := stock.NewDevice(dev, conn.NewStdNetBind(), stock.NewLogger(stock.LogLevelSilent, ""))
	t.Cleanup(wg.Close)
	if err := wg.IpcSet(fmt.Sprintf("private_key=%x\npublic_key=%x\nendpoint=127.0.0.1:%d\nallowed_ip=100.64.0.0/10\n",
		keys.PrivateKey[:], server.keys.PublicKey[:], server.port)); err != nil {
		t.Fatal(err)
	}
	if err := wg.Up(); err != nil {
		t.Fatal(err)
	}
	return keys, wg, stack
}

// The engine changed; the classical protocol must not have. The second half is roaming: a client
// that changes network comes from another address, and the answer has to follow it. The engine's
// origin leaves that to its caller; third_party/tailscale-wireguard-go/PATCHES.md puts it back.
func TestAStockWireGuardClientConnectsAndRoams(t *testing.T) {
	t.Parallel()
	server := newTestNode(t, "100.64.0.1/10", nil)
	keys, wg, stack := stockClient(t, server)
	peer := Peer{PublicKey: hex.EncodeToString(keys.PublicKey[:]), AllowedIPs: []netip.Prefix{netip.MustParsePrefix("100.64.0.9/32")}}
	if err := server.dev.SetPeers([]Peer{peer}); err != nil {
		t.Fatal(err)
	}
	echo, err := ListenEcho(server.dev, 9999, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = echo.Close() })
	talk := func(when string) string {
		t.Helper()
		deadline := time.Now().Add(12 * time.Second)
		for {
			ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
			c, err := stack.DialContextTCPAddrPort(ctx, netip.MustParseAddrPort("100.64.0.1:9999"))
			cancel()
			if err == nil {
				_ = c.SetDeadline(time.Now().Add(3 * time.Second))
				buf := make([]byte, 4)
				if _, err = c.Write(append([]byte{ModeByteEcho}, "ping"...)); err == nil {
					_, err = c.Read(buf)
				}
				_ = c.Close()
			}
			if err == nil {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("%s: %v", when, err)
			}
		}
		peers, err := server.dev.Peers()
		if err != nil || len(peers) != 1 || peers[0].HybridSession {
			t.Fatalf("%s: peers = %+v, %v", when, peers, err)
		}
		return peers[0].Endpoint
	}
	first := talk("first contact")
	if first == "" {
		t.Fatal("the server did not learn where the client is")
	}
	if err := wg.IpcSet("listen_port=0\n"); err != nil { // a new socket, so a new source port
		t.Fatal(err)
	}
	if second := talk("after moving"); second == first {
		t.Fatalf("the client moved and the server still answers %s", second)
	}
}

// A phone that goes from Wi-Fi to 5G keeps its session. The WireGuard app opens a new socket and sends one keepalive
// (wgBumpSockets), and takes the tunnel to be up. The gateway has to follow it there: a phone that hears nothing makes a
// new handshake only after 15 seconds.
func TestAGatewayFollowsAPhoneThatChangesNetwork(t *testing.T) {
	for _, way := range []string{"download", "upload"} {
		t.Run(way, func(t *testing.T) {
			t.Parallel()
			keys, err := crypto.GenerateKeypair()
			if err != nil {
				t.Fatal(err)
			}
			mux := transport.NewMux(transport.Config{PrivateKey: keys.PrivateKey}, []string{transport.UDP})
			dev, err := New(Config{Mode: ModeNetstack, PrivateKey: keys.PrivateKey, TransportMux: mux,
				Addresses: []netip.Prefix{netip.MustParsePrefix("100.64.0.1/10")}})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = dev.Close() })
			port, err := dev.ListenPort()
			if err != nil {
				t.Fatal(err)
			}
			gateway := &testNode{keys: keys, dev: dev, port: port}
			phone, wg, stack := stockClient(t, gateway)
			if err := dev.SetPeers([]Peer{{PublicKey: hex.EncodeToString(phone.PublicKey[:]), Profile: true,
				AllowedIPs: []netip.Prefix{netip.MustParsePrefix("100.64.0.9/32")}}}); err != nil {
				t.Fatal(err)
			}
			listener, err := dev.Listen("tcp", "100.64.0.1:9999")
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = listener.Close() })
			served := make(chan net.Conn, 1)
			go func() {
				if c, err := listener.Accept(); err == nil {
					served <- c
				}
			}()
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			c, err := stack.DialContextTCPAddrPort(ctx, netip.MustParseAddrPort("100.64.0.1:9999"))
			if err != nil {
				t.Fatal(err)
			}
			from, to := net.Conn(c), <-served
			if way == "download" {
				from, to = to, from
			}
			t.Cleanup(func() { _ = from.Close(); _ = to.Close() })
			go func() {
				block := make([]byte, 1000)
				for {
					if _, err := from.Write(block); err != nil {
						return
					}
					time.Sleep(time.Millisecond)
				}
			}()
			arrives := func(within time.Duration) time.Duration {
				t.Helper()
				began := time.Now()
				_ = to.SetReadDeadline(began.Add(within))
				if _, err := io.ReadFull(to, make([]byte, 200_000)); err != nil {
					t.Fatalf("nothing more arrived in %v: %v", within, err)
				}
				return time.Since(began)
			}
			arrives(10 * time.Second)
			if err := wg.IpcSet("listen_port=0\n"); err != nil { // a new socket, so a new address
				t.Fatal(err)
			}
			wg.SendKeepalivesToPeersWithCurrentKeypair()
			t.Logf("200 kB after the move: %v", arrives(5*time.Second))
		})
	}
}
