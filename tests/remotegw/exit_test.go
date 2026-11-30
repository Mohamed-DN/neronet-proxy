//go:build rgwit

package remotegw

import (
	"context"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/crypto"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
)

// Slice 3 of ADR 0043: the remote server as a mesh exit (ADR 0032), with the real sovereign-node
// binary and the userspace egress, against a stub control plane. Real WireGuard clients (the
// data-plane code the apps run) connect to the node's UDP port directly, as app devices do when
// they are direct clients of a mesh exit.

// hostSink listens on addr and records the source address of every connection.
type hostSink struct {
	ln   net.Listener
	mu   sync.Mutex
	from []netip.Addr
}

func newHostSink(t *testing.T, addr string) *hostSink {
	t.Helper()
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		t.Fatalf("listen %s: %v", addr, err)
	}
	h := &hostSink{ln: ln}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			if ap, err := netip.ParseAddrPort(c.RemoteAddr().String()); err == nil {
				h.mu.Lock()
				h.from = append(h.from, ap.Addr())
				h.mu.Unlock()
			}
			go func() {
				defer c.Close()
				b := make([]byte, 5)
				if _, err := io.ReadFull(c, b); err == nil {
					_, _ = c.Write(b)
				}
			}()
		}
	}()
	return h
}

func (h *hostSink) sources() []netip.Addr {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]netip.Addr(nil), h.from...)
}

// wgClient is a real WireGuard device (the app's data plane) that sends everything to the node.
func wgClient(t *testing.T, overlay string, nodePub [32]byte, nodePort int, psk string) (*dataplane.Device, *crypto.Keypair) {
	t.Helper()
	kp, err := crypto.GenerateKeypair()
	if err != nil {
		t.Fatal(err)
	}
	dev, err := dataplane.New(dataplane.Config{
		Mode: dataplane.ModeNetstack, PrivateKey: kp.PrivateKey,
		Addresses: []netip.Prefix{netip.MustParsePrefix(overlay + "/10")},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = dev.Close() })
	if err := dev.SetPeers([]dataplane.Peer{{
		PublicKey: hex.EncodeToString(nodePub[:]), Endpoint: fmt.Sprintf("127.0.0.1:%d", nodePort),
		AllowedIPs:          []netip.Prefix{netip.MustParsePrefix("0.0.0.0/0")},
		PersistentKeepalive: 1,
		PresharedKey:        psk,
	}}); err != nil {
		t.Fatal(err)
	}
	return dev, kp
}

func echoes(dev *dataplane.Device, target string, within time.Duration) bool {
	ctx, cancel := context.WithTimeout(context.Background(), within)
	defer cancel()
	c, err := dev.DialContext(ctx, "tcp", target)
	if err != nil {
		return false
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(within))
	if _, err := c.Write([]byte("hello")); err != nil {
		return false
	}
	b := make([]byte, 5)
	_, err = io.ReadFull(c, b)
	return err == nil && string(b) == "hello"
}

func TestGatewayBinaryAsAMeshExitLeavesWithTheServersAddress(t *testing.T) {
	dir := t.TempDir()
	bin := buildNode(t, dir)
	public := publicAddr(t)

	nodeKeys, err := crypto.GenerateKeypair()
	if err != nil {
		t.Fatal(err)
	}
	identity := filepath.Join(dir, "node_identity.key")
	if err := os.WriteFile(identity, nodeKeys.PrivateKey[:], 0o600); err != nil {
		t.Fatal(err)
	}
	udpPort := freePort(t)

	// A "metadata service" and a loopback service: refused whatever the client is allowed.
	hasMeta := exec.Command("ip", "addr", "add", "169.254.169.254/32", "dev", "lo").Run() == nil
	if hasMeta {
		t.Cleanup(func() { _ = exec.Command("ip", "addr", "del", "169.254.169.254/32", "dev", "lo").Run() })
	}
	t.Logf("metadata address 169.254.169.254 available on lo for the refusal check: %v", hasMeta)
	internet := newHostSink(t, public+":0") // stands for a destination outside the mesh
	loop := newHostSink(t, "127.0.0.1:0")
	var meta *hostSink
	if hasMeta {
		meta = newHostSink(t, "169.254.169.254:0")
	}

	// A device of the exit has no known address: like a profile device it holds a static preshared key
	// and the node answers it wherever its authenticated handshake came from (ADR 0029).
	psk := strings.Repeat("5a", 32)
	direct, directKP := wgClient(t, "100.64.0.30", nodeKeys.PublicKey, udpPort, psk)     // a device assigned this exit
	unlisted, _ := wgClient(t, "100.64.0.31", nodeKeys.PublicKey, udpPort, psk)          // not in the netmap at all
	meshOnly, meshOnlyKP := wgClient(t, "100.64.0.32", nodeKeys.PublicKey, udpPort, psk) // a device nobody assigned an exit

	doc := &control.NetmapResponse{
		Version: 1, GeneratedAtUnix: time.Now().Unix(), MaxStalenessSeconds: 3600,
		Self: control.NetmapSelf{OverlayIPv4: "100.64.0.9", MTU: 1280, ListenPort: uint16(udpPort)},
		Peers: []control.NetmapPeer{
			// allow_lan: the test's "internet" is the container's private address. Loopback and the
			// metadata address stay refused even so (ADR 0032).
			{NodeID: "app-direct", PublicKeyHex: hex.EncodeToString(directKP.PublicKey[:]), AllowedIPs: []string{"100.64.0.30/32"},
				Profile: true, PresharedKeyHex: psk, Exit: &control.NetmapExit{Via: "self", NodeID: "gw-test", AllowLAN: true}},
			{NodeID: "app-noexit", PublicKeyHex: hex.EncodeToString(meshOnlyKP.PublicKey[:]), AllowedIPs: []string{"100.64.0.32/32"},
				Profile: true, PresharedKeyHex: psk},
		},
	}
	cp := newStubControl(t, false, nil, nil, control.NetmapPeer{})
	cp.override = doc

	env := map[string]string{
		"SOVEREIGN_CONTROL_PLANE_URL":  cp.srv.URL,
		"SOVEREIGN_NODE_KEY_PATH":      identity,
		"SOVEREIGN_DATAPLANE":          "netstack",
		"SOVEREIGN_ENABLE_EXIT_BRIDGE": "true",
		"SOVEREIGN_SOCKS5_LISTEN_ADDR": fmt.Sprintf("127.0.0.1:%d", freePort(t)),
		"SOVEREIGN_HTTP_LISTEN_ADDR":   fmt.Sprintf("127.0.0.1:%d", freePort(t)),
	}
	node := startNode(t, bin, dir, env)
	defer func() {
		if t.Failed() {
			t.Logf("node log:\n%s", node.log.String())
		}
	}()
	waitFor(t, "the registration as an exit", 20*time.Second, func() bool { r, _ := cp.registrations(); return len(r) > 0 })
	regs, _ := cp.registrations()
	if regs[0].Role != "EXIT_BRIDGE" {
		t.Fatalf("registered as %q, want EXIT_BRIDGE", regs[0].Role)
	}

	target := internet.ln.Addr().String()
	defer func() {
		if t.Failed() {
			st, _ := direct.Peers()
			t.Logf("client peers: %+v; client stats: %+v; destination saw %v", st, direct.Stats(), internet.sources())
		}
	}()
	waitFor(t, "an authorised client to reach the destination through the exit", 40*time.Second, func() bool {
		return echoes(direct, target, 4*time.Second)
	})

	// It left with the server's address: the destination saw this host's address, not the
	// client's overlay address.
	srcs := internet.sources()
	if len(srcs) == 0 {
		t.Fatal("the destination saw no connection")
	}
	for _, a := range srcs {
		if a.String() != public {
			t.Fatalf("the destination saw %s, want the server's address %s", a, public)
		}
		if a == netip.MustParseAddr("100.64.0.30") {
			t.Fatal("the client's overlay address leaked to the destination")
		}
	}

	// Loopback and the metadata address are refused for an authorised client with allow_lan.
	if echoes(direct, loop.ln.Addr().String(), 4*time.Second) {
		t.Fatal("the exit reached its own loopback for a client")
	}
	if len(loop.sources()) != 0 {
		t.Fatal("a connection reached the loopback service")
	}
	if meta != nil {
		if echoes(direct, meta.ln.Addr().String(), 4*time.Second) {
			t.Fatal("the exit reached the metadata address for a client")
		}
		if len(meta.sources()) != 0 {
			t.Fatal("a connection reached the metadata address")
		}
	}

	// A client the netmap does not list, and a mesh member that is no exit client, get nothing.
	before := len(internet.sources())
	if echoes(unlisted, target, 5*time.Second) {
		t.Fatal("a client outside the netmap left through the exit")
	}
	if echoes(meshOnly, target, 5*time.Second) {
		t.Fatal("a device with no exit assigned left through the exit")
	}
	if got := len(internet.sources()); got != before {
		t.Fatalf("the destination saw %d new connections from clients that must not leave", got-before)
	}

	// Stopping the node leaks nothing: the client's traffic has nowhere to go and the destination
	// sees no new connection.
	node.stop()
	time.Sleep(time.Second)
	before = len(internet.sources())
	if echoes(direct, target, 5*time.Second) {
		t.Fatal("traffic still left after the node stopped")
	}
	if got := len(internet.sources()); got != before {
		t.Fatalf("%d connections reached the destination after the node stopped", got-before)
	}
	_ = strings.TrimSpace
}
