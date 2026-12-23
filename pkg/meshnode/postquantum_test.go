package meshnode

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"encoding/pem"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/bridge"
	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/crypto"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
	"github.com/sovereign/proxy/v4/pkg/membership"
)

func TestPostQuantumModeIsReadStrictly(t *testing.T) {
	for in, want := range map[string]PostQuantumMode{
		"": PostQuantumPreferred, "preferred": PostQuantumPreferred, " Required ": PostQuantumRequired, "off": PostQuantumOff,
	} {
		if got, err := ParsePostQuantumMode(in); err != nil || got != want {
			t.Errorf("%q = %q, %v; want %q", in, got, err, want)
		}
	}
	for _, bad := range []string{"require", "on", "true", "strict"} {
		if got, err := ParsePostQuantumMode(bad); err == nil {
			t.Errorf("%q was read as %q: an operator who meant required would run without it", bad, got)
		}
	}
	if _, err := Start(t.Context(), Params{PostQuantum: "requird"}); err == nil || !strings.Contains(err.Error(), "requird") {
		t.Errorf("a node started with an unknown mode: %v", err)
	}
}

func TestRequiredRefusesToStartWithAClassicalMethod(t *testing.T) {
	served := Params{VLESSSocksListen: ":1081", VLESSSocksAddr: "gateway:1081", XrayConfig: "/run/xray.json"}
	for name, p := range map[string]Params{
		"announced":                      {VLESSPort: 443},
		"served without being announced": served,
	} {
		if err := PostQuantumPreferred.checkMethods(p); err != nil {
			t.Errorf("%s: preferred: %v", name, err)
		}
		p.PostQuantum = PostQuantumRequired
		if _, err := Start(t.Context(), p); err == nil || !strings.Contains(err.Error(), "VLESS") {
			t.Errorf("%s: err = %v; REALITY's key exchange is classical", name, err)
		}
	}
	if err := PostQuantumRequired.checkMethods(Params{VLESSSocksListen: ":1081"}); err != nil {
		t.Errorf("half of the settings start nothing: %v", err)
	}
}

// The setting has to travel from Params to what the console is told and to the device. Each step is
// tested above on its own; these two tests are about the way between them.
func TestTheNodeTellsTheConsoleWhatItsModeAllows(t *testing.T) {
	for mode, want := range map[PostQuantumMode]bool{"": true, PostQuantumRequired: true, PostQuantumOff: false} {
		told := make(chan []string, 1)
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.HasSuffix(r.URL.Path, "/challenge"):
				_, _ = w.Write([]byte(`{"nonce":"` + strings.Repeat("ab", 32) + `","cp_public_key":"` + strings.Repeat("09", 32) + `"}`))
			case strings.HasSuffix(r.URL.Path, "/register"):
				var body struct {
					Capability control.CapabilityDesc `json:"capability"`
				}
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
				}
				told <- body.Capability.Capabilities
				_, _ = w.Write([]byte(`{"assigned_node_id":"n1","overlay_ipv4":"100.64.0.2"}`))
			default:
				http.NotFound(w, r)
			}
		}))
		h, err := Start(t.Context(), Params{ControlURL: server.URL, IdentityPath: filepath.Join(t.TempDir(), "node.key"), PostQuantum: mode})
		if err != nil {
			t.Fatal(err)
		}
		h.Stop()
		server.Close()
		select {
		case got := <-told:
			if slices.Contains(got, HybridCapability) != want {
				t.Errorf("mode %q: the console was told %v", mode, got)
			}
		default:
			t.Errorf("mode %q: the node did not register", mode)
		}
	}
}

func TestRequiredReachesTheDeviceOfAStartedNode(t *testing.T) {
	peerKey := strings.Repeat("33", 32) // the document says nothing of hybrid, as an older console's does
	stored := netmapFor(1, netip.MustParseAddr("100.64.0.1"), allowAllPolicy("a", netip.MustParseAddr("100.64.0.1")),
		control.NetmapPeer{NodeID: "b", PublicKeyHex: peerKey, AllowedIPs: []string{"100.64.0.2/32"}})
	spike := dataplane.SpikeConfig{
		Addresses: []netip.Prefix{netip.MustParsePrefix("100.64.0.1/10")},
		Peers:     []dataplane.Peer{{PublicKey: peerKey, Endpoint: "127.0.0.1:9", AllowedIPs: []netip.Prefix{netip.MustParsePrefix("100.64.0.2/32")}}},
	}
	write := func(path string, v any) {
		t.Helper()
		raw, err := json.Marshal(v)
		if err == nil {
			err = os.WriteFile(path, raw, 0o600)
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	for _, source := range []string{"stored netmap", "spike document"} {
		for mode, want := range map[PostQuantumMode]bool{PostQuantumRequired: true, PostQuantumPreferred: false} {
			keys, err := crypto.GenerateKeypair()
			if err != nil {
				t.Fatal(err)
			}
			free, err := net.ListenPacket("udp4", ":0") // not the default port: the computer may run WireGuard
			if err != nil {
				t.Fatal(err)
			}
			port := uint16(free.LocalAddr().(*net.UDPAddr).Port)
			_ = free.Close()
			dir := t.TempDir()
			opts := dataplaneOptions{
				WGListenPort: port,
				Mode:         string(dataplane.ModeNetstack), Keypair: keys, IdentityPath: filepath.Join(dir, "node.key"),
				Netfilter: acl.NewNetstackFilter(), Netmaps: &netmapHolder{}, PostQuantum: mode, NoEndpoints: true,
				Bridge: bridge.NewNetstackBridge(bridge.NewSandboxPolicyEngine(bridge.SandboxPolicyConfig{}), bridge.NewDoHResolver(nil), bridge.NewGuardian(0)),
			}
			if source == "stored netmap" {
				write(netmapPathFor(opts.IdentityPath), persistedNetmap{FetchedAtUnix: time.Now().Unix(), Netmap: stored})
			} else {
				opts.SpikeConfig = filepath.Join(dir, "spike.json")
				write(opts.SpikeConfig, spike)
			}
			stop, err := startDataplane(t.Context(), opts)
			if err != nil {
				t.Fatal(err)
			}
			peers, err := opts.Netmaps.get().dev.Peers()
			if err != nil || len(peers) != 1 || peers[0].Hybrid != want {
				t.Errorf("%s, %s: peers = %+v, %v; want hybrid %v", source, mode, peers, err, want)
			}
			stop()
		}
	}
}

func TestANodeAnnouncesHybridUnlessItIsOff(t *testing.T) {
	base := capability(false, "IT", 0)
	for mode, want := range map[PostQuantumMode]bool{PostQuantumPreferred: true, PostQuantumRequired: true, PostQuantumOff: false} {
		got := withHybrid(base, mode)
		if slices.Contains(got.Capabilities, HybridCapability) != want {
			t.Errorf("%s: capabilities = %v", mode, got.Capabilities)
		}
	}
	if slices.Contains(base.Capabilities, HybridCapability) {
		t.Fatal("the caller's list was changed")
	}
}

func TestTheModeDecidesTheHandshakeOfEveryPeer(t *testing.T) {
	doc := profileDoc() // one node, one profile device
	capable := doc[0]
	capable.NodeID, capable.PublicKeyHex, capable.HybridHandshake = "node-new", strings.Repeat("33", 32), true
	doc[1].HybridHandshake = true // a document that marks a stock client by mistake
	doc = append(doc, capable)
	for mode, want := range map[PostQuantumMode][3]bool{ // old node, profile device, new node
		"":                   {false, false, true},
		PostQuantumPreferred: {false, false, true},
		PostQuantumRequired:  {true, false, true},
		PostQuantumOff:       {false, false, false},
	} {
		peers, _, err := netmapPeers(doc, nil)
		if err != nil {
			t.Fatal(err)
		}
		got := mode.apply(peers)
		for i := range want {
			if got[i].Hybrid != want[i] {
				t.Errorf("mode %q, peer %d: hybrid = %v, want %v", mode, i, got[i].Hybrid, want[i])
			}
		}
	}
}

// Every way a peer set reaches the device has to go through the mode: a netmap, a revocation and a
// change of the pinned transport each rebuild the set from the document.
func TestRequiredHoldsOnEveryPathToTheDevice(t *testing.T) {
	a, b := newOverlayNode(t, "100.64.0.1/10"), newOverlayNode(t, "100.64.0.2/10")
	m := managerFor(t, a)
	m.postQuantum = PostQuantumRequired
	apply := m.setPeers
	var last []dataplane.Peer
	calls := 0
	m.setPeers = func(p []dataplane.Peer) error { last, calls = p, calls+1; return apply(p) }
	check := func(when string) {
		t.Helper()
		if len(last) != 1 || !last[0].Hybrid {
			t.Fatalf("%s: a classical peer reached the device: %+v", when, last)
		}
	}
	other := control.NetmapPeer{NodeID: "node-c", PublicKeyHex: strings.Repeat("44", 32), AllowedIPs: []string{"100.64.0.3/32"}}
	doc := netmapFor(1, a.addr, allowAllPolicy("a", a.addr, b.addr), b.peerEntry("b"))
	if err := m.Apply(doc, time.Now()); err != nil {
		t.Fatal(err)
	}
	check("netmap")
	m.pin = &transportPin{}
	m.reapplyPaths()
	check("pin")
	doc = netmapFor(2, a.addr, allowAllPolicy("a", a.addr, b.addr), b.peerEntry("b"), other)
	if err := m.Apply(doc, time.Now()); err != nil {
		t.Fatal(err)
	}
	m.ApplyRevocations([]string{other.PublicKeyHex}, 2)
	check("revocation")
	if calls != 4 {
		t.Fatalf("the device was changed %d times, want 4: a path was not exercised", calls)
	}
}

// Two nodes on their netmaps: traffic passes when both documents say hybrid. A node that requires it
// never ends up in a classical session: one that was told nothing answers it in kind, and is refused
// when it calls first.
func TestTwoNodesUseHybridFromTheirNetmaps(t *testing.T) {
	run := func(t *testing.T, flag bool, aMode, bMode PostQuantumMode) (error, int, int) {
		a, b := newOverlayNode(t, "100.64.0.1/10"), newOverlayNode(t, "100.64.0.2/10")
		echo, err := dataplane.ListenEcho(b.dev, 9999, nil)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = echo.Close() })
		mA, mB := managerFor(t, a), managerFor(t, b)
		mA.postQuantum, mB.postQuantum = aMode, bMode
		pa, pb := a.peerEntry("a"), b.peerEntry("b")
		pa.HybridHandshake, pb.HybridHandshake = flag, flag
		if err := mA.Apply(netmapFor(1, a.addr, allowAllPolicy("a", a.addr, b.addr), pb), time.Now()); err != nil {
			t.Fatal(err)
		}
		if err := mB.Apply(netmapFor(1, b.addr, allowAllPolicy("b", b.addr, a.addr), pa), time.Now()); err != nil {
			t.Fatal(err)
		}
		err = echoOnce(t, a, b.addr, 9999, 6*time.Second)
		h := &netmapHolder{}
		h.set(mA)
		hybrid, classical, ok := h.tunnelSessions()
		if !ok {
			t.Fatal("no session count from a running data plane")
		}
		return err, hybrid, classical
	}
	for name, c := range map[string]struct {
		flag              bool
		a, b              PostQuantumMode
		up                bool
		hybrid, classical int
	}{
		"both announced":             {true, PostQuantumPreferred, PostQuantumPreferred, true, 1, 0},
		"neither announced":          {false, PostQuantumPreferred, PostQuantumPreferred, true, 0, 1},
		"both require, old console":  {false, PostQuantumRequired, PostQuantumRequired, true, 1, 0},
		"one requires and calls":     {false, PostQuantumRequired, PostQuantumPreferred, true, 1, 0},
		"one requires and is called": {false, PostQuantumPreferred, PostQuantumRequired, false, 0, 0},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			err, hybrid, classical := run(t, c.flag, c.a, c.b)
			if (err == nil) != c.up || hybrid != c.hybrid || classical != c.classical {
				t.Fatalf("up = %v (%v), sessions hybrid %d classical %d; want up %v, %d, %d", err == nil, err, hybrid, classical, c.up, c.hybrid, c.classical)
			}
		})
	}
}

func TestSessionsAreCountedByWhatTheDeviceDid(t *testing.T) {
	now := time.Now()
	hybrid, classical := countSessions([]dataplane.PeerStatus{
		{HybridSession: true, LastHandshake: now},
		{LastHandshake: now.Add(-time.Minute)},
		{LastHandshake: now.Add(-time.Hour)},                      // expired
		{HybridSession: true, LastHandshake: now.Add(-time.Hour)}, // expired, hybrid
		{HybridSession: true},                                     // never
		{},                                                        // never
	}, now)
	if hybrid != 1 || classical != 1 {
		t.Fatalf("hybrid %d, classical %d", hybrid, classical)
	}
	c := newNodeMetrics()
	if strings.Contains(c.RenderPrometheus(), "tunnel_sessions") {
		t.Fatal("a node with no data plane reports sessions")
	}
	f := func() (int, int, bool) { return 2, 1, true }
	c.sessions.Store(&f)
	for _, line := range []string{`sovereign_node_tunnel_sessions{key_exchange="hybrid"} 2`, `sovereign_node_tunnel_sessions{key_exchange="classical"} 1`} {
		if !strings.Contains(c.RenderPrometheus(), line) {
			t.Errorf("missing %q", line)
		}
	}
}

// Whoever writes the netmap can call a node a profile device: with a pre-shared key of their choice both
// ends would then do a classical handshake. "required" takes nobody's word for it but the operator's.
func TestRequiredDoesNotTakeANodeForAProfileDeviceOnTheNetmapsWord(t *testing.T) {
	for name, c := range map[string]struct {
		allowed, signed, warnOnly bool
		up                        bool
	}{
		"nobody vouches":                {},
		"the operator serves profiles":  {allowed: true, up: true},
		"the owner's signed list":       {signed: true, up: true},
		"a signed list that only warns": {signed: true, warnOnly: true},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			a, b := newOverlayNode(t, "100.64.0.1/10"), newOverlayNode(t, "100.64.0.2/10")
			mA, mB := managerFor(t, a), managerFor(t, b)
			pa, pb := a.peerEntry("a"), b.peerEntry("b")
			for _, p := range []*control.NetmapPeer{&pa, &pb} {
				p.HybridHandshake, p.Profile, p.PresharedKeyHex, p.Endpoints = true, true, staticPSKHex, nil
			}
			for _, m := range []*netmapManager{mA, mB} {
				m.postQuantum, m.pqProfiles = PostQuantumRequired, c.allowed
				if c.signed {
					// What the list refuses is membership's to test; here everything in the document is on it.
					list := &membership.List{Devices: []membership.Device{
						{NodeID: "a", PublicKeyHex: a.keyHex(), Addresses: pa.AllowedIPs, Profile: true},
						{NodeID: "b", PublicKeyHex: b.keyHex(), Addresses: pb.AllowedIPs, Profile: true},
					}}
					m.membership = &membershipGuard{list: list, warnOnly: c.warnOnly}
				}
			}
			da := netmapFor(1, a.addr, allowAllPolicy("a", a.addr, b.addr), pb)
			db := netmapFor(1, b.addr, allowAllPolicy("b", b.addr, a.addr), pa)
			if err := mA.Apply(da, time.Now()); err != nil {
				t.Fatal(err)
			}
			if err := mB.Apply(db, time.Now()); err != nil {
				t.Fatal(err)
			}
			for _, n := range []*overlayNode{a, b} {
				peers, err := n.dev.Peers()
				if err != nil {
					t.Fatal(err)
				}
				if (len(peers) == 1) != c.up {
					t.Fatalf("the device has %d peer(s), want up = %v", len(peers), c.up)
				}
			}
			// The other ways a peer set is rebuilt keep it out as well.
			mA.pin = &transportPin{}
			mA.reapplyPaths()
			mA.ApplyRevocations([]string{strings.Repeat("44", 32)}, 2)
			if peers, _ := a.dev.Peers(); (len(peers) == 1) != c.up {
				t.Fatalf("after a rebuild the device has %d peer(s), want up = %v", len(peers), c.up)
			}
		})
	}
}

// The console's netmap holds pre-shared keys: "required" has to reach the connection it comes over.
func TestRequiredRefusesAConsoleWithAClassicalConnection(t *testing.T) {
	for _, c := range []struct {
		mode    PostQuantumMode
		console []tls.CurveID
		want    bool
	}{
		{PostQuantumPreferred, []tls.CurveID{tls.X25519}, true},
		{PostQuantumRequired, []tls.CurveID{tls.X25519}, false},
		{PostQuantumRequired, []tls.CurveID{tls.X25519MLKEM768}, true},
	} {
		var asked atomic.Int32
		server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			asked.Add(1)
			http.NotFound(w, r)
		}))
		server.Config.ErrorLog = log.New(io.Discard, "", 0)
		server.TLS = &tls.Config{CurvePreferences: c.console}
		server.StartTLS()
		dir := t.TempDir()
		ca := filepath.Join(dir, "ca.pem")
		if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw}), 0o600); err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
		if h, err := Start(ctx, Params{ControlURL: server.URL, ControlCA: ca, IdentityPath: filepath.Join(dir, "node.key"), DataplaneMode: "off", PostQuantum: c.mode}); err == nil {
			h.Stop()
		}
		cancel()
		server.Close()
		if got := asked.Load() > 0; got != c.want {
			t.Errorf("mode %q, a console with %v: reached = %v, want %v", c.mode, c.console, got, c.want)
		}
	}
	// A laboratory may allow plain http to another machine; not together with "required".
	_, err := Start(t.Context(), Params{ControlURL: "http://192.0.2.1", AllowInsecureControl: true, IdentityPath: filepath.Join(t.TempDir(), "k"), DataplaneMode: "off", PostQuantum: PostQuantumRequired})
	if err == nil || !strings.Contains(err.Error(), "https") {
		t.Errorf("plain http to another machine: %v", err)
	}
}
