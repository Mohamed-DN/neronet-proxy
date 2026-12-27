package meshnode

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/crypto"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
)

// meshServer is a control plane with one other device in the mesh. excluded makes it answer as the console does for a
// blocked node: with a refused heartbeat, or, once the credential is gone too, with a refused registration.
type meshServer struct {
	*httptest.Server
	cp       *crypto.Keypair
	peer     string
	excluded atomic.Int32 // 0 admitted, else the path that refuses
	acls     atomic.Int32
	beats    atomic.Int32
	enrols   atomic.Int32
}

const (
	refusesHeartbeat = 1 + iota
	refusesRegistration
	refusesNetmap
	isDown
)

func newMeshServer(t *testing.T) *meshServer {
	t.Helper()
	cp, err := crypto.GenerateKeypair()
	if err != nil {
		t.Fatal(err)
	}
	other, err := crypto.GenerateKeypair()
	if err != nil {
		t.Fatal(err)
	}
	s := &meshServer{cp: cp, peer: hex.EncodeToString(other.PublicKey[:])}
	s.Server = httptest.NewServer(http.HandlerFunc(s.serve))
	t.Cleanup(s.Close)
	return s
}

func (s *meshServer) serve(w http.ResponseWriter, r *http.Request) {
	refuse := func(status int, code string) {
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": "refused", "code": code})
	}
	state := s.excluded.Load()
	answer := func(v any) { _ = json.NewEncoder(w).Encode(v) }
	if state == isDown {
		w.WriteHeader(503)
		return
	}
	switch r.URL.Path {
	case "/v4/control/challenge":
		answer(control.ChallengeResponse{Nonce: hex.EncodeToString(make([]byte, 32)), ControlPlanePubHex: hex.EncodeToString(s.cp.PublicKey[:])})
	case "/v4/control/register":
		if state == refusesRegistration {
			refuse(403, "node_excluded")
			return
		}
		s.enrols.Add(1)
		answer(control.RegisterResponse{AssignedNodeID: "n1", OverlayIPv4: "100.64.0.2", OverlayIPv6: "fd7a:115c:a1e0::2", Credential: "nnt1_x"})
	case "/v4/control/heartbeat":
		switch state {
		case refusesHeartbeat:
			refuse(403, "awaiting_approval")
		case refusesRegistration:
			refuse(401, "")
		default:
			s.beats.Add(1)
			answer(control.HeartbeatResponse{Acknowledged: true, NetmapVersion: 5, PolicyEpoch: 9})
		}
	case "/v4/control/netmap":
		if state == refusesNetmap {
			refuse(403, "awaiting_approval")
			return
		}
		answer(control.NetmapResponse{
			Version: 5, MaxStalenessSeconds: 86400,
			Self:  control.NetmapSelf{OverlayIPv4: "100.64.0.2", MTU: 1380},
			Peers: []control.NetmapPeer{{NodeID: "n2", PublicKeyHex: s.peer, AllowedIPs: []string{"100.64.0.3/32"}}},
		})
	case "/v4/control/sync-acls":
		s.acls.Add(1)
		w.WriteHeader(404)
	default:
		w.WriteHeader(404)
	}
}

func eventually(t *testing.T, what string, is func() bool) {
	t.Helper()
	for end := time.Now().Add(10 * time.Second); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
		if is() {
			return
		}
	}
	t.Fatalf("still waiting: %s", what)
}

// A node the control plane has put out of the mesh stops carrying traffic by itself, at once: the other devices drop
// it, and it must not go on trusting them for the day a stored document may last. It comes back when it is admitted.
func TestAnExcludedNodeLeavesTheMeshAndComesBack(t *testing.T) {
	for name, how := range map[string]int32{"heartbeat refused": refusesHeartbeat, "registration refused": refusesRegistration} {
		t.Run(name, func(t *testing.T) {
			s := newMeshServer(t)
			dir := t.TempDir()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			h, err := Start(ctx, Params{
				ControlURL: s.URL, IdentityPath: filepath.Join(dir, "node.key"),
				DataplaneMode: string(dataplane.ModeNetstack), beatEvery: 20 * time.Millisecond,
			})
			if err != nil {
				t.Fatal(err)
			}
			defer h.Stop()
			m := h.netmaps.get()
			stored := func() bool { _, err := os.Stat(filepath.Join(dir, netmapFileName)); return err == nil }
			if peerCount(t, m.dev) != 1 || !stored() {
				t.Fatal("the node did not start with its peer")
			}

			s.excluded.Store(how)
			eventually(t, "the excluded node to drop its peers and its stored document", func() bool {
				return peerCount(t, m.dev) == 0 && !stored()
			})

			s.excluded.Store(0)
			eventually(t, "the admitted node to have its peers again", func() bool {
				return peerCount(t, m.dev) == 1 && stored()
			})
		})
	}
}

func TestAnExcludedNodeDoesNotStartOnItsStoredDocument(t *testing.T) {
	s := newMeshServer(t)
	dir := t.TempDir()
	path := filepath.Join(dir, netmapFileName)
	raw, _ := json.Marshal(persistedNetmap{FetchedAtUnix: time.Now().Unix(), Netmap: &control.NetmapResponse{Version: 5}})
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	s.excluded.Store(refusesRegistration)
	client := control.NewClient(s.URL)
	keys, _ := crypto.GenerateKeypair()
	_, err := registerWithRetryN(context.Background(), client, enrolmentFor(keys, ""), "CLIENT_ORIGIN", control.CapabilityDesc{}, 1, false)
	if err == nil {
		t.Fatal("registered")
	}
	leaveIfExcluded(err, filepath.Join(dir, "node.key"))
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("the stored document is still there: %v", err)
	}
}

// A node that starts while it is out of the mesh joins it when it is let in, without anybody restarting it.
func TestANodeStartedWhileExcludedJoinsWhenItIsLetIn(t *testing.T) {
	s := newMeshServer(t)
	s.excluded.Store(refusesRegistration)
	dir := t.TempDir()
	stop := make(chan os.Signal, 1)
	var enrolled atomic.Int32
	ended := make(chan error, 1)
	go func() {
		ended <- runUntil(func() <-chan os.Signal { return stop }, Params{
			ControlURL: s.URL, IdentityPath: filepath.Join(dir, "node.key"),
			DataplaneMode: string(dataplane.ModeNetstack), beatEvery: 20 * time.Millisecond,
			OnEnrolled: func() { enrolled.Add(1) },
		})
	}()
	time.Sleep(200 * time.Millisecond)
	if enrolled.Load() != 0 {
		t.Fatal("enrolled while excluded")
	}
	s.excluded.Store(0)
	eventually(t, "the node to run on a netmap", func() bool {
		_, err := os.Stat(filepath.Join(dir, netmapFileName))
		return err == nil
	})
	if enrolled.Load() != 1 {
		t.Fatalf("OnEnrolled ran %d times", enrolled.Load())
	}
	stop <- os.Interrupt
	if err := <-ended; err != nil {
		t.Fatal(err)
	}
}

func TestAHeldNodeDoesNotStartOnItsStoredDocument(t *testing.T) {
	s := newMeshServer(t)
	dir := t.TempDir()
	doc := &control.NetmapResponse{
		Version: 4, Self: control.NetmapSelf{OverlayIPv4: "100.64.0.2", MTU: 1380},
		Peers: []control.NetmapPeer{{NodeID: "n2", PublicKeyHex: s.peer, AllowedIPs: []string{"100.64.0.3/32"}}},
	}
	raw, _ := json.Marshal(persistedNetmap{FetchedAtUnix: time.Now().Unix(), Netmap: doc})
	path := filepath.Join(dir, netmapFileName)
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	s.excluded.Store(refusesNetmap)
	h, err := Start(context.Background(), Params{
		ControlURL: s.URL, IdentityPath: filepath.Join(dir, "node.key"),
		DataplaneMode: string(dataplane.ModeNetstack), beatEvery: time.Hour,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer h.Stop()
	if got := peerCount(t, h.netmaps.get().dev); got != 0 {
		t.Fatalf("%d peer(s) before the first heartbeat", got)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("the stored document is still there: %v", err)
	}
}

func TestExclusionRetriesARemovalTheDataPlaneRefused(t *testing.T) {
	a, b := newOverlayNode(t, "100.64.0.41/10"), newOverlayNode(t, "100.64.0.42/10")
	m := managerFor(t, a)
	if err := m.Apply(netmapFor(3, a.addr, allowAllPolicy("a", a.addr, b.addr), b.peerEntry("b")), time.Now()); err != nil {
		t.Fatal(err)
	}
	m.router = newRouterPort(m.port)
	m.router.want(true)
	refuse(m, 1)
	m.Exclude()
	if m.router.report() != nil {
		t.Fatal("a node out of the mesh keeps its port at the router")
	}
	if m.FailedClosed() {
		t.Fatal("recorded as out of the mesh with the peer still in the data plane")
	}
	m.Exclude()
	if got := peerCount(t, a.dev); got != 0 || !m.FailedClosed() {
		t.Fatalf("%d peer(s) left after the second refusal", got)
	}
}

// Where the data plane is on, the policy comes with the netmap alone.
func TestTheHeartbeatDoesNotFetchASecondPolicy(t *testing.T) {
	s := newMeshServer(t)
	h, err := Start(context.Background(), Params{
		ControlURL: s.URL, IdentityPath: filepath.Join(t.TempDir(), "node.key"),
		DataplaneMode: string(dataplane.ModeNetstack), beatEvery: 10 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer h.Stop()
	time.Sleep(50 * time.Millisecond) // beats that ran before the data plane was up
	before := s.acls.Load()
	time.Sleep(200 * time.Millisecond)
	if got := s.acls.Load(); got != before {
		t.Fatalf("%d policies fetched beside the netmap", got-before)
	}
}

// A control plane, or an earlier self, whose clock was ahead must not put off the staleness bound.
func TestADocumentFromTheFutureIsNotFreshForLonger(t *testing.T) {
	a, b := newOverlayNode(t, "100.64.0.43/10"), newOverlayNode(t, "100.64.0.44/10")
	now := time.Now()
	doc := netmapFor(3, a.addr, allowAllPolicy("a", a.addr, b.addr), b.peerEntry("b"))
	doc.MaxStalenessSeconds = 60
	doc.GeneratedAtUnix = now.Add(48 * time.Hour).Unix()

	m := managerFor(t, a)
	if err := m.Apply(doc, now); err != nil {
		t.Fatal(err)
	}
	if !m.EnforceStaleness(now.Add(61 * time.Second)) {
		t.Fatal("a document dated two days ahead outlived its bound")
	}

	raw, _ := json.Marshal(persistedNetmap{FetchedAtUnix: now.Add(24 * time.Hour).Unix(), Netmap: doc})
	if err := os.WriteFile(m.path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	c := newOverlayNode(t, "100.64.0.45/10")
	restarted := managerFor(t, c)
	restarted.path = m.path
	if loaded, err := restarted.LoadPersisted(now); err != nil || !loaded {
		t.Fatalf("loaded %v, %v", loaded, err)
	}
	if !restarted.EnforceStaleness(now.Add(61 * time.Second)) {
		t.Fatal("a document stored under a wrong clock outlived its bound")
	}
}
