package meshnode

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
)

func storeDocument(t *testing.T, dir string, stored persistedNetmap) {
	t.Helper()
	raw, err := json.Marshal(stored)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, netmapFileName), raw, 0o600); err != nil {
		t.Fatal(err)
	}
}

func storedDocument(t *testing.T, dir string) *persistedNetmap {
	t.Helper()
	stored, err := readPersistedNetmap(filepath.Join(dir, netmapFileName))
	if err != nil {
		return &persistedNetmap{Netmap: &control.NetmapResponse{}}
	}
	return stored
}

// After a power cut the node can be back before the control plane. It runs on what it stored, and hears from the
// control plane as soon as there is one, without anybody restarting it.
func TestANodeStartedWithoutTheControlPlaneHearsFromItLater(t *testing.T) {
	s := newMeshServer(t)
	s.excluded.Store(isDown)
	dir := t.TempDir()
	storeDocument(t, dir, persistedNetmap{FetchedAtUnix: time.Now().Unix(), Netmap: &control.NetmapResponse{
		Version: 4, MaxStalenessSeconds: 86400, Self: control.NetmapSelf{OverlayIPv4: "100.64.0.2", MTU: 1380},
		Peers: []control.NetmapPeer{{NodeID: "n2", PublicKeyHex: s.peer, AllowedIPs: []string{"100.64.0.3/32"}}},
	}})
	stop := make(chan os.Signal, 1)
	ended := make(chan error, 1)
	go func() {
		ended <- runUntil(func() <-chan os.Signal { return stop }, Params{
			ControlURL: s.URL, IdentityPath: filepath.Join(dir, "node.key"),
			DataplaneMode: string(dataplane.ModeNetstack), beatEvery: 20 * time.Millisecond,
		})
	}()
	time.Sleep(2 * time.Second)
	if got := s.beats.Load(); got != 0 {
		t.Fatalf("%d heartbeats answered by a control plane that is down", got)
	}
	s.excluded.Store(0)
	eventually(t, "the node to beat, and to run on the new document", func() bool {
		return s.beats.Load() > 0 && storedDocument(t, dir).Netmap.Version == 5
	})
	// Many nodes can sit behind one address, and the control plane limits what one address may ask.
	if got := s.enrols.Load(); got != 1 {
		t.Errorf("registered %d times to come back once", got)
	}
	stop <- os.Interrupt
	if err := <-ended; err != nil {
		t.Fatal(err)
	}
}

// The registration belongs to the key it was made with. If the identity is another one when the node starts again, that
// one registers for itself: its peers would never hear of it otherwise.
func TestARegistrationIsNotUsedWithAnotherKey(t *testing.T) {
	s := newMeshServer(t)
	s.excluded.Store(isDown)
	dir := t.TempDir()
	storeDocument(t, dir, persistedNetmap{FetchedAtUnix: time.Now().Unix(), Netmap: &control.NetmapResponse{
		Version: 4, MaxStalenessSeconds: 86400, Self: control.NetmapSelf{OverlayIPv4: "100.64.0.2", MTU: 1380},
	}})
	stop := make(chan os.Signal, 1)
	ended := make(chan error, 1)
	key := filepath.Join(dir, "node.key")
	go func() {
		ended <- runUntil(func() <-chan os.Signal { return stop }, Params{
			ControlURL: s.URL, IdentityPath: key,
			DataplaneMode: string(dataplane.ModeNetstack), beatEvery: 20 * time.Millisecond,
		})
	}()
	time.Sleep(2 * time.Second)
	if err := os.Remove(key); err != nil {
		t.Fatal(err)
	}
	s.excluded.Store(0)
	eventually(t, "the new key to be registered too", func() bool { return s.enrols.Load() == 2 && s.beats.Load() > 0 })
	stop <- os.Interrupt
	if err := <-ended; err != nil {
		t.Fatal(err)
	}
}

// Put out of the mesh while it ran on what it had stored.
func TestANodeOnItsStoredDocumentLeavesWhenItIsExcluded(t *testing.T) {
	s := newMeshServer(t)
	s.excluded.Store(isDown)
	dir := t.TempDir()
	storeDocument(t, dir, persistedNetmap{FetchedAtUnix: time.Now().Unix(), Netmap: &control.NetmapResponse{
		Version: 4, MaxStalenessSeconds: 86400, Self: control.NetmapSelf{OverlayIPv4: "100.64.0.2", MTU: 1380},
		Peers: []control.NetmapPeer{{NodeID: "n2", PublicKeyHex: s.peer, AllowedIPs: []string{"100.64.0.3/32"}}},
	}})
	h, err := Start(t.Context(), Params{
		ControlURL: s.URL, IdentityPath: filepath.Join(dir, "node.key"),
		DataplaneMode: string(dataplane.ModeNetstack), beatEvery: 20 * time.Millisecond, startOver: func(*registered) {},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer h.Stop()
	m := h.netmaps.get()
	if peerCount(t, m.dev) != 1 {
		t.Fatal("the node does not run on its stored document")
	}
	s.excluded.Store(refusesRegistration)
	eventually(t, "the excluded node to drop its peers", func() bool { return peerCount(t, m.dev) == 0 })
}

// In a network where nothing changes the document is old, and still true: every heartbeat said so.
func TestAQuietNetworkIsStillKnownAfterARestart(t *testing.T) {
	a, b := newOverlayNode(t, "100.64.0.51/10"), newOverlayNode(t, "100.64.0.52/10")
	m := managerFor(t, a)
	start := time.Now().Add(-72 * time.Hour)
	doc := netmapFor(3, a.addr, allowAllPolicy("a", a.addr, b.addr), b.peerEntry("b"))
	doc.MaxStalenessSeconds, doc.GeneratedAtUnix = 86400, start.Unix()
	if err := m.Apply(doc, start); err != nil {
		t.Fatal(err)
	}
	restarted := func(now time.Time) bool {
		r := managerFor(t, newOverlayNode(t, "100.64.0.53/10"))
		r.path = m.path
		loaded, err := r.LoadPersisted(now)
		if err != nil {
			t.Fatal(err)
		}
		return loaded && !r.EnforceStaleness(now)
	}
	if restarted(time.Now()) {
		t.Fatal("ran on a document nobody confirmed for three days")
	}
	lastHeard := time.Now().Add(-time.Hour)
	m.StillCurrent(lastHeard)
	if !restarted(time.Now()) {
		t.Fatal("a document confirmed an hour ago was thrown away")
	}
	if restarted(lastHeard.Add(25 * time.Hour)) {
		t.Fatal("a document outlived its bound")
	}

	// Not a write for every heartbeat.
	before, _ := os.ReadFile(m.path)
	m.StillCurrent(lastHeard.Add(time.Minute))
	if after, _ := os.ReadFile(m.path); string(after) != string(before) {
		t.Fatal("stored again after a minute")
	}
}

// A device removed after the document was stored does not come back with a restart.
func TestARevocationOutlivesARestart(t *testing.T) {
	a, b, c := newOverlayNode(t, "100.64.0.54/10"), newOverlayNode(t, "100.64.0.55/10"), newOverlayNode(t, "100.64.0.56/10")
	m := managerFor(t, a)
	entry := b.peerEntry("b")
	if err := m.Apply(netmapFor(3, a.addr, allowAllPolicy("a", a.addr, b.addr), entry, c.peerEntry("c")), time.Now()); err != nil {
		t.Fatal(err)
	}
	m.ApplyRevocations([]string{entry.PublicKeyHex}, 4)

	node := newOverlayNode(t, "100.64.0.57/10")
	restarted := managerFor(t, node)
	restarted.path = m.path
	if loaded, err := restarted.LoadPersisted(time.Now()); err != nil || !loaded {
		t.Fatalf("loaded %v, %v", loaded, err)
	}
	if got := peerCount(t, node.dev); got != 1 {
		t.Fatalf("%d peers after the restart, want only the one that was not revoked", got)
	}
}

// loadsAt reports whether a node restarted at now, without the control plane, runs on the document at path.
func loadsAt(t *testing.T, path string, now time.Time) (*netmapManager, bool) {
	t.Helper()
	m := managerFor(t, newOverlayNode(t, "100.64.0.60/10"))
	m.path = path
	loaded, err := m.LoadPersisted(now)
	if err != nil {
		t.Fatal(err)
	}
	return m, loaded
}

// The document on disk is the older one after a write that failed. Heartbeats speak of the running one.
func TestAFailedWriteIsMadeUpForAndConfirmsNothingOlder(t *testing.T) {
	a, b := newOverlayNode(t, "100.64.0.61/10"), newOverlayNode(t, "100.64.0.62/10")
	m := managerFor(t, a)
	now := time.Now()
	doc := func(version uint64, peers ...control.NetmapPeer) *control.NetmapResponse {
		d := netmapFor(version, a.addr, allowAllPolicy("a", a.addr, b.addr), peers...)
		d.MaxStalenessSeconds, d.GeneratedAtUnix = 86400, now.Unix()
		return d
	}
	if err := m.Apply(doc(3, b.peerEntry("b")), now); err != nil {
		t.Fatal(err)
	}
	path := m.path
	m.path = filepath.Join(t.TempDir(), "missing", netmapFileName)
	if err := m.Apply(doc(4), now); err != nil {
		t.Fatal(err)
	}
	m.StillCurrent(now.Add(2 * time.Hour))
	m.path = path
	if stored, _ := readPersistedNetmap(path); stored.Netmap.Version != 3 || stored.ConfirmedAtUnix != 0 {
		t.Fatalf("version %d confirmed at %d", stored.Netmap.Version, stored.ConfirmedAtUnix)
	}
	// Room again: the next heartbeat is enough.
	m.StillCurrent(now.Add(2*time.Hour + time.Second))
	if stored, _ := readPersistedNetmap(path); stored.Netmap.Version != 4 {
		t.Fatalf("version %d is still on disk", stored.Netmap.Version)
	}
}

func TestAConfirmationUnderAWrongClockDoesNotKeepTheDocument(t *testing.T) {
	a, b := newOverlayNode(t, "100.64.0.63/10"), newOverlayNode(t, "100.64.0.64/10")
	m := managerFor(t, a)
	now, day := time.Now(), 24*time.Hour
	doc := netmapFor(3, a.addr, allowAllPolicy("a", a.addr, b.addr), b.peerEntry("b"))
	doc.MaxStalenessSeconds, doc.GeneratedAtUnix = 86400, now.Unix()
	if err := m.Apply(doc, now); err != nil {
		t.Fatal(err)
	}
	m.StillCurrent(now.Add(30 * day))
	if _, loaded := loadsAt(t, m.path, now.Add(2*day)); loaded {
		t.Fatal("a beat dated 30 days ahead keeps the document")
	}
	m.StillCurrent(now.Add(30 * day))
	m.StillCurrent(now.Add(time.Minute))
	if stored, _ := readPersistedNetmap(m.path); stored.ConfirmedAtUnix != now.Add(time.Minute).Unix() {
		t.Fatal("the clock was put right and the file was not")
	}
	// A machine without a hardware clock starts a little in the past.
	if _, loaded := loadsAt(t, m.path, now.Add(-time.Hour)); !loaded {
		t.Fatal("a small lead lost the document")
	}
}

func TestARevocationAtTheDocumentsOwnVersionOutlivesARestart(t *testing.T) {
	a, b := newOverlayNode(t, "100.64.0.65/10"), newOverlayNode(t, "100.64.0.66/10")
	m := managerFor(t, a)
	entry := b.peerEntry("b")
	doc := netmapFor(3, a.addr, allowAllPolicy("a", a.addr, b.addr), entry)
	if err := m.Apply(doc, time.Now()); err != nil {
		t.Fatal(err)
	}
	m.setPeers = func(set func([]dataplane.Peer) error) func([]dataplane.Peer) error {
		return func(peers []dataplane.Peer) error {
			if stored, _ := readPersistedNetmap(m.path); len(stored.Revoked) != 0 {
				t.Error("the disk came before the removal")
			}
			return set(peers)
		}
	}(m.setPeers)
	m.ApplyRevocations([]string{entry.PublicKeyHex}, 3)

	restarted, _ := loadsAt(t, m.path, time.Now())
	if got := peerCount(t, restarted.dev); got != 0 {
		t.Fatalf("%d revoked peer(s) back after a restart", got)
	}
	// Lifted by the next document.
	next := *doc
	next.Version = 4
	if err := restarted.Apply(&next, time.Now()); err != nil {
		t.Fatal(err)
	}
	if got := peerCount(t, restarted.dev); got != 1 {
		t.Fatal("a withdrawn revocation still holds")
	}
}
