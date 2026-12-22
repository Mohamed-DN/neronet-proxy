package meshnode

import (
	"bufio"
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strings"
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
	if err := serveWhois(ctx, m.whois, path, ""); err != nil {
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

	m.Confirm(time.Now())
	if err := m.Apply(whoisDocument(1), time.Now()); err != nil {
		t.Fatal(err)
	}
	table := next("table")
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
	// A stored document, or one from a control plane whose clock runs an hour ahead, is not contact.
	doc := whoisDocument(1)
	doc.GeneratedAtUnix = time.Now().Add(time.Hour).Unix()
	if err := m.Apply(doc, time.Now()); err != nil {
		t.Fatal(err)
	}
	if line, _ := m.whois.line("", time.Now()); !line.Stale {
		t.Fatalf("no contact yet: %+v", line)
	}
	m.Confirm(time.Now())
	if line, _ := m.whois.line("", time.Now().Add(whoisStale/2)); line.Stale || line.AgeMS < 1 {
		t.Fatalf("recent contact: %+v", line)
	}
	if line, _ := m.whois.line("", time.Now().Add(whoisStale+time.Second)); !line.Stale {
		t.Fatalf("old contact: %+v", line)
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
		if err := serveWhois(ctx, newWhoisState(), path, ""); err == nil {
			t.Errorf("%s was accepted", path)
		}
	}
	if raw, _ := os.ReadFile(file); string(raw) != "keep" {
		t.Error("a file that is not a socket was replaced")
	}

	path := filepath.Join(dir, "s")
	if err := serveWhois(ctx, newWhoisState(), path, "no-such-group"); err == nil {
		t.Error("an unknown group was accepted")
	}
	if _, err := os.Lstat(path); err == nil {
		t.Error("a socket was left with the wrong group")
	}
	// Twice: the second start finds the socket of the first.
	for range 2 {
		if err := serveWhois(ctx, newWhoisState(), path, ""); err != nil {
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
