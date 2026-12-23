package meshnode

import (
	"bufio"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
)

const (
	whoisLaptop  = "aa"
	whoisGateway = "bb"
	whoisPhone   = "cc"
)

func whoisDocument(version uint64) *control.NetmapResponse {
	key := func(b string) string { return strings.Repeat(b, 32) }
	return &control.NetmapResponse{
		Version: version,
		Peers: []control.NetmapPeer{
			{NodeID: "laptop", PublicKeyHex: key(whoisLaptop), AllowedIPs: []string{"100.64.0.5/32"}},
			{NodeID: "gateway", PublicKeyHex: key(whoisGateway), AllowedIPs: []string{"100.64.0.1/32", "100.64.0.9/32"}},
		},
		Identities: []control.NetmapIdentity{
			{NodeID: "laptop", PublicKeyHex: key(whoisLaptop), Addresses: []string{"100.64.0.5", "fd00::5"}, PersonID: "usr-1", PersonSource: "signed-in"},
			{NodeID: "gateway", PublicKeyHex: key(whoisGateway), Addresses: []string{"100.64.0.1"}, Forwards: true},
			{NodeID: "phone", PublicKeyHex: key(whoisPhone), Addresses: []string{"100.64.0.9"}, Via: "gateway", PersonID: "usr-2", PersonSource: "assigned"},
		},
	}
}

func whoisNodes(devices []whoisDevice) []string {
	ids := []string{}
	for _, d := range devices {
		ids = append(ids, d.NodeID)
	}
	return ids
}

func TestWhoisLeavesOutWhatNothingVouchesFor(t *testing.T) {
	cases := map[string]struct {
		revoked []string
		change  func(*control.NetmapResponse)
		want    []string
	}{
		"everyone":              {want: []string{"laptop", "gateway", "phone"}},
		"a revoked device":      {revoked: []string{whoisLaptop}, want: []string{"gateway", "phone"}},
		"behind a gateway":      {revoked: []string{whoisPhone}, want: []string{"laptop", "gateway"}},
		"a revoked gateway":     {revoked: []string{whoisGateway}, want: []string{"laptop"}},
		"an address held twice": {change: func(d *control.NetmapResponse) { d.Identities[2].Addresses[0] = "100.64.0.1" }, want: []string{"laptop"}},
		"a gateway not listed":  {change: func(d *control.NetmapResponse) { d.Identities[2].Via = "other" }, want: []string{"laptop", "gateway"}},
	}
	for name, c := range cases {
		doc := whoisDocument(1)
		if c.change != nil {
			c.change(doc)
		}
		revoked := map[string]uint64{}
		for _, k := range c.revoked {
			revoked[strings.Repeat(k, 32)] = 1
		}
		if got := whoisNodes(whoisDevices(doc, revoked)); !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: %v, want %v", name, got, c.want)
		}
	}
	if whoisDevices(nil, nil) != nil {
		t.Error("no document must name nobody")
	}
}

func whoisManager(t *testing.T) *netmapManager {
	t.Helper()
	m := newNetmapManager(nil, nil, acl.NewNetstackFilter(), filepath.Join(t.TempDir(), "identity"), 51820, "", [32]byte{}, nil)
	m.setPeers = func([]dataplane.Peer) error { return nil }
	return m
}

// whoisWatch connects and returns a function that reads the next line of the given type.
func whoisWatch(t *testing.T, path string) func(kind string) whoisLine {
	t.Helper()
	conn, err := net.Dial("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	if _, err := conn.Write([]byte("{\"v\":1,\"cmd\":\"watch\"}\n")); err != nil {
		t.Fatal(err)
	}
	in := bufio.NewReader(conn)
	return func(kind string) whoisLine {
		t.Helper()
		_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
		for {
			raw, err := in.ReadBytes('\n')
			if err != nil {
				t.Fatal(err)
			}
			var line whoisLine
			if err := json.Unmarshal(raw, &line); err != nil {
				t.Fatal(err)
			}
			if line.Type == kind {
				return line
			}
		}
	}
}

func TestWhoisWatchTellsOfEveryChange(t *testing.T) {
	m := whoisManager(t)
	path := filepath.Join(t.TempDir(), "whois.sock")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := serveWhois(ctx, m.whois, path, "", 0); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("socket mode: %v %v", info, err)
	}

	next := whoisWatch(t, path)
	first := next("table")
	if !first.Stale || first.AgeMS != -1 || len(first.Devices) != 0 {
		t.Fatalf("before the control plane has answered: %+v", first)
	}

	if err := m.Apply(whoisDocument(1), time.Now()); err != nil {
		t.Fatal(err)
	}
	m.whois.confirm()
	table := next("table")
	if table.Stale {
		table.Stale = next("alive").Stale
	}
	if table.Stale || len(table.Devices) != 3 || table.Seq <= first.Seq || table.Boot != first.Boot {
		t.Fatalf("after a document: %+v", table)
	}
	if d := table.Devices[0]; d.Kind != "person" || d.PersonID != "usr-1" || d.PersonSource != "signed-in" || len(d.Addresses) != 2 {
		t.Fatalf("laptop: %+v", d)
	}
	if d := table.Devices[1]; d.Kind != "none" || d.PersonID != "" || !d.Forwards {
		t.Fatalf("gateway: %+v", d)
	}
	if d := table.Devices[2]; d.Via != "gateway" || d.PersonID != "usr-2" {
		t.Fatalf("phone: %+v", d)
	}

	// A newer document with the same people is no news; the alive line carries the same number.
	if err := m.Apply(whoisDocument(2), time.Now()); err != nil {
		t.Fatal(err)
	}
	if alive := next("alive"); alive.Seq != table.Seq || alive.Stale {
		t.Fatalf("alive: %+v", alive)
	}

	begin := time.Now()
	m.ApplyRevocations([]string{strings.Repeat(whoisLaptop, 32)}, 3)
	cut := next("table")
	if got := whoisNodes(cut.Devices); !reflect.DeepEqual(got, []string{"gateway", "phone"}) || cut.Seq != table.Seq+1 {
		t.Fatalf("after a revocation: %+v", cut)
	}
	if took := time.Since(begin); took > time.Second {
		t.Fatalf("told after %s", took)
	}
}

func TestWhoisForgetsARevokedDeviceEvenIfTheDataPlaneRefuses(t *testing.T) {
	m := whoisManager(t)
	if err := m.Apply(whoisDocument(1), time.Now()); err != nil {
		t.Fatal(err)
	}
	m.setPeers = func([]dataplane.Peer) error { return os.ErrInvalid }
	m.ApplyRevocations([]string{strings.Repeat(whoisLaptop, 32)}, 2)
	line, _ := m.whois.line("", time.Now())
	if got := whoisNodes(line.Devices); !reflect.DeepEqual(got, []string{"gateway", "phone"}) {
		t.Fatal(got)
	}
}

func TestWhoisAgesByTheLocalClock(t *testing.T) {
	m := whoisManager(t)
	// A stored document, or one from a control plane whose clock runs an hour ahead, confirms nothing.
	doc := whoisDocument(1)
	doc.GeneratedAtUnix = time.Now().Add(time.Hour).Unix()
	if err := m.Apply(doc, time.Now()); err != nil {
		t.Fatal(err)
	}
	if line, _ := m.whois.line("", time.Now()); !line.Stale {
		t.Fatalf("not confirmed yet: %+v", line)
	}
	// The control plane answered, which says nothing about this table.
	m.Confirm(time.Now())
	if line, _ := m.whois.line("", time.Now()); !line.Stale {
		t.Fatalf("an answer is not a confirmation: %+v", line)
	}
	m.whois.confirm()
	if line, _ := m.whois.line("", time.Now().Add(whoisStale/2)); line.Stale || line.AgeMS < 1 {
		t.Fatalf("just confirmed: %+v", line)
	}
	if line, _ := m.whois.line("", time.Now().Add(whoisStale+time.Second)); !line.Stale {
		t.Fatalf("confirmed long ago: %+v", line)
	}
}

// A table that arrives while the service is not reading, together with a tick, must still arrive as a table.
func TestWhoisTellsASlowReaderOfTheChange(t *testing.T) {
	m := whoisManager(t)
	if err := m.Apply(whoisDocument(1), time.Now()); err != nil {
		t.Fatal(err)
	}
	m.whois.confirm()
	const readers = 16
	var ready, done sync.WaitGroup
	changed := make(chan struct{})
	for range readers {
		// A pipe has no buffer: the node is stuck in its write until somebody reads.
		service, node := net.Pipe()
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		go serveWhoisConn(ctx, m.whois, "b", node)
		ready.Add(1)
		done.Go(func() {
			_, _ = service.Write([]byte("{\"v\":1,\"cmd\":\"watch\"}\n"))
			in := bufio.NewReader(service)
			if _, err := in.ReadBytes('\n'); err != nil {
				t.Error(err)
			}
			ready.Done()
			<-changed
			_ = service.SetReadDeadline(time.Now().Add(5 * time.Second))
			for {
				raw, err := in.ReadBytes('\n')
				var line whoisLine
				if err != nil || json.Unmarshal(raw, &line) != nil {
					t.Errorf("%q: %v", raw, err)
					return
				}
				if line.Seq == 1 {
					continue
				}
				if line.Type != "table" {
					t.Errorf("number %d came first in a line of type %s", line.Seq, line.Type)
				}
				return
			}
		})
	}
	ready.Wait()
	time.Sleep(whoisAlive + 200*time.Millisecond)
	m.ApplyRevocations([]string{strings.Repeat(whoisLaptop, 32)}, 2)
	time.Sleep(whoisAlive + 200*time.Millisecond)
	close(changed)
	done.Wait()
}

// The table is current only when the control plane holds the document applied here.
func TestWhoisIsConfirmedOnlyByTheVersionHeld(t *testing.T) {
	var serve atomic.Pointer[control.NetmapResponse]
	var asked atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked.Add(1)
		doc := serve.Load()
		if doc == nil {
			http.Error(w, "{}", http.StatusInternalServerError)
			return
		}
		_ = json.NewEncoder(w).Encode(doc)
	}))
	defer server.Close()
	m := whoisManager(t)
	m.client = control.NewClient(server.URL)
	holder := &netmapHolder{}
	holder.set(m)
	beat := func(version uint64) whoisLine {
		m.whois.current = time.Time{}
		holder.onHeartbeat(t.Context(), "n", &control.HeartbeatResponse{NetmapVersion: version})
		line, _ := m.whois.line("", time.Now())
		return line
	}

	serve.Store(whoisDocument(500))
	if line := beat(500); line.Stale || len(line.Devices) != 3 {
		t.Fatalf("fetched: %+v", line)
	}
	if line := beat(500); line.Stale || asked.Load() != 1 {
		t.Fatalf("the same version: %+v, %d fetches", line, asked.Load())
	}
	serve.Store(nil)
	if line := beat(501); !line.Stale {
		t.Fatalf("a newer document could not be fetched: %+v", line)
	}
	// Restored from a backup: the number is lower and the laptop has no person any more.
	m.ApplyRevocations([]string{strings.Repeat(whoisGateway, 32)}, 501)
	restored := whoisDocument(40)
	restored.Identities[0].PersonID, restored.Identities[0].PersonSource = "", ""
	serve.Store(restored)
	// The gateway was revoked in the time the backup does not know: the restored document decides.
	if line := beat(40); line.Stale || len(line.Devices) != 3 || line.Devices[0].Kind != "none" || m.Version() != 40 {
		t.Fatalf("the version went back: %+v, held %d", line, m.Version())
	}
}

func TestWhoisIsEmptyAfterFailingClosed(t *testing.T) {
	m := whoisManager(t)
	doc := whoisDocument(1)
	doc.MaxStalenessSeconds = 60
	if err := m.Apply(doc, time.Now()); err != nil {
		t.Fatal(err)
	}
	if !m.EnforceStaleness(time.Now().Add(2 * time.Minute)) {
		t.Fatal("did not fail closed")
	}
	if line, _ := m.whois.line("", time.Now()); len(line.Devices) != 0 {
		t.Fatalf("%+v", line)
	}
}

func TestWhoisSocketRefusesWhatItShould(t *testing.T) {
	dir := t.TempDir()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	file := filepath.Join(dir, "file")
	if err := os.WriteFile(file, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{file, "relative.sock", filepath.Join(dir, "missing", "s")} {
		if err := serveWhois(ctx, newWhoisState(), path, "", 0); err == nil {
			t.Errorf("%s was accepted", path)
		}
	}
	if raw, _ := os.ReadFile(file); string(raw) != "keep" {
		t.Error("a file that is not a socket was replaced")
	}

	path := filepath.Join(dir, "s")
	if err := serveWhois(ctx, newWhoisState(), path, "no-such-group", 0); err == nil {
		t.Error("an unknown group was accepted")
	}
	if _, err := os.Lstat(path); err == nil {
		t.Error("a socket was left with the wrong group")
	}
	// Twice: the second start finds the socket of the first.
	for range 2 {
		if err := serveWhois(ctx, newWhoisState(), path, "", 0); err != nil {
			t.Fatal(err)
		}
	}
	conn, err := net.Dial("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_, _ = conn.Write([]byte("GET / HTTP/1.1\n"))
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	raw, err := bufio.NewReader(conn).ReadString('\n')
	if err != nil || !strings.Contains(raw, `"type":"error"`) || !strings.Contains(raw, `"stale":true`) {
		t.Fatalf("%q %v", raw, err)
	}
}

// Who may ask for this computer's screen goes to the services with the table, and a change of it is a new table.
func TestWhoisCarriesTheSharedScreen(t *testing.T) {
	w := newWhoisState()
	w.publish(nil, nil)
	before, _ := w.line("", time.Now())
	if before.Screen != nil {
		t.Fatalf("%+v", before.Screen)
	}
	screen := &control.SharedScreen{People: []control.ScreenGuest{{ID: "usr-1", Name: "Anna"}}}
	w.publish(nil, screen)
	after, _ := w.line("", time.Now())
	if after.Seq == before.Seq || after.Screen != screen {
		t.Fatalf("%+v then %+v", before, after)
	}
}
