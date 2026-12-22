package meshnode

import (
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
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
	_, err := Start(t.Context(), Params{PostQuantum: PostQuantumRequired, VLESSPort: 443})
	if err == nil || !strings.Contains(err.Error(), "VLESS") {
		t.Fatalf("err = %v; REALITY's key exchange is classical", err)
	}
	if err := PostQuantumPreferred.checkMethods(443); err != nil {
		t.Fatal(err)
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

// Two nodes on their netmaps: traffic passes when both documents say hybrid, and a node that
// requires it does not talk to one that was told nothing.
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
		"both announced":              {true, PostQuantumPreferred, PostQuantumPreferred, true, 1, 0},
		"neither announced":           {false, PostQuantumPreferred, PostQuantumPreferred, true, 0, 1},
		"both require, old console":   {false, PostQuantumRequired, PostQuantumRequired, true, 1, 0},
		"one requires, one cannot":    {false, PostQuantumRequired, PostQuantumPreferred, false, 0, 0},
		"one cannot, the other wants": {false, PostQuantumPreferred, PostQuantumRequired, false, 0, 0},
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
		{LastHandshake: now.Add(-time.Hour)}, // expired
		{},                                   // never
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
