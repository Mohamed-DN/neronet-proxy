package meshnode

import (
	"bufio"
	"context"
	"io"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
	"github.com/sovereign/proxy/v4/pkg/entrance"
)

func TestAnEntranceIsOpenWhileThereArePages(t *testing.T) {
	const photos, notes = "photos.home.example.org", "notes.home.example.org"
	socket := filepath.Join(t.TempDir(), "node.sock")
	g, err := newGate(socket, "", func(_ context.Context, _, address string) (net.Conn, error) {
		ours, theirs := net.Pipe()
		go func() {
			in := bufio.NewReader(theirs)
			for {
				line, err := in.ReadString('\n')
				if err != nil {
					_ = theirs.Close()
					return
				}
				_, _ = io.WriteString(theirs, address+" heard "+line)
			}
		}()
		return ours, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	defer g.close()
	page := func(name, address string) control.EntrancePage {
		return control.EntrancePage{Name: name, Address: address, Port: 443}
	}
	there := func() bool { _, err := os.Lstat(socket); return err == nil }
	come := func(header string) (net.Conn, func(string) string) {
		t.Helper()
		c, err := net.Dial("unix", socket)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = c.Close() })
		read := bufio.NewReader(c)
		return c, func(say string) string {
			_ = c.SetDeadline(time.Now().Add(3 * time.Second))
			_, _ = io.WriteString(c, header+say)
			header = ""
			line, err := read.ReadString('\n')
			if os.IsTimeout(err) {
				return "open"
			}
			return line
		}
	}
	wish := func(name string) string { return `{"name":"` + name + `","from":"198.51.100.7"}` + "\n" }

	if there() {
		t.Error("a socket without a page")
	}
	g.set([]control.EntrancePage{page(photos, "100.64.0.5"), page(photos, "169.254.169.254"), page(photos, "192.168.7.1"), page("photos", "100.127.0.4"),
		page("PHOTOS.home.example.org", "100.127.0.4"), {Name: photos, Address: "100.127.0.4", Port: 22}, page(photos, "nowhere")})
	if there() {
		t.Error("strangers can be led out of the mesh, or to something that is no page")
	}
	g.set([]control.EntrancePage{page(photos, "100.127.0.4"), page(notes, "100.127.0.5")})
	if is, err := os.Lstat(socket); err != nil || is.Mode().Perm() != 0o600 {
		t.Fatalf("%v %v", is, err)
	}
	_, a := come(wish(photos))
	_, b := come(wish(notes))
	if got := a("hello\n"); got != "100.127.0.4:443 heard hello\n" {
		t.Errorf("%q", got)
	}
	if got := b("hello\n"); got != "100.127.0.5:443 heard hello\n" {
		t.Errorf("%q", got)
	}
	for what, header := range map[string]string{
		"another name": wish("other.home.example.org"), "an address": wish("100.127.0.4"), "nonsense": "hello\n", "no visitor": `{"name":"` + photos + `"}` + "\n",
		"more than there is": `{"name":"` + photos + `","from":"198.51.100.7","address":"10.0.0.1:22"}` + "\n", "too long": strings.Repeat("x", entrance.WishLimit+1),
	} {
		if _, c := come(header); c("hello\n") != "" {
			t.Errorf("%s was let in", what)
		}
	}

	g.set([]control.EntrancePage{page(photos, "100.127.0.4"), page(notes, "100.127.0.6")})
	if a("still\n") != "100.127.0.4:443 heard still\n" {
		t.Error("a page that stayed lost its visitor")
	}
	if got := b("still\n"); got != "" {
		t.Errorf("a page that moved kept its visitor: %q", got)
	}
	silent, _ := come("")
	time.Sleep(20 * time.Millisecond)
	g.set(nil)
	if there() || a("still\n") != "" {
		t.Error("something is open without a page")
	}
	_ = silent.SetReadDeadline(time.Now().Add(3 * time.Second))
	if _, err := silent.Read(make([]byte, 1)); err != io.EOF {
		t.Errorf("who had not said anything yet: %v", err)
	}
	g.set([]control.EntrancePage{page(photos, "100.127.0.4")})
	if _, c := come(wish(photos)); c("again\n") != "100.127.0.4:443 heard again\n" {
		t.Error("it does not open again")
	}
	g.close()
	g.set([]control.EntrancePage{page(photos, "100.127.0.4")})
	if there() {
		t.Error("it opened after the node ended")
	}
}

func TestAnEntranceWaitsForItsDirectory(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "later")
	g, err := newGate(filepath.Join(dir, "node.sock"), "", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer g.close()
	g.set([]control.EntrancePage{{Name: "photos.home.example.org", Address: "100.127.0.4", Port: 443}})
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	g.settle()
	if _, err := os.Lstat(g.socket); err != nil {
		t.Error(err)
	}
}

// A document brings links and entrances, another takes them away, and one that is too old leaves nothing open.
func TestLinksComeAndGoWithTheDocument(t *testing.T) {
	dir := t.TempDir()
	policy, whois := acl.NewNetstackFilter(), newWhoisState()
	w, err := newDoorway(filepath.Join(dir, "door.sock"), filepath.Join(dir, "pages.json"), policy, whois)
	if err != nil {
		t.Fatal(err)
	}
	g, err := newGate(filepath.Join(dir, "node.sock"), "", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer g.close()
	judged := 0
	at := time.Now()
	m := &netmapManager{path: filepath.Join(dir, netmapFileName), revoked: map[string]uint64{}, netfilter: policy, whois: whois, door: w, entrance: g,
		judgePages: func() { judged++ }, setServices: func(*dataplane.ServiceTable) {}, setPeers: func([]dataplane.Peer) error { return nil }}
	m.wall = func() time.Time { return at }
	document := func(version uint64, links ...control.DoorLink) *control.NetmapResponse {
		doc := &control.NetmapResponse{Version: version, GeneratedAtUnix: at.Unix(), MaxStalenessSeconds: 3600}
		doc.Self.DoorLinks = links
		if len(links) > 0 {
			doc.Self.DoorEntrances = []string{"100.64.0.9", "nonsense"}
			doc.Self.EntrancePages = []control.EntrancePage{{Name: links[0].Name, Address: "100.127.0.4", Port: 443}}
		}
		return doc
	}
	link := control.DoorLink{ID: "l1", ServiceID: "svc-1", Name: "photos.home.example.org", SecretSHA256: strings.Repeat("0a", 32),
		EndsAt: at.Add(10 * time.Minute).UTC().Format(time.RFC3339)}
	apply := func(doc *control.NetmapResponse) {
		t.Helper()
		if err := m.Apply(doc, at); err != nil {
			t.Fatal(err)
		}
	}
	socket := func() bool { _, err := os.Lstat(g.socket); return err == nil }
	apply(document(1, link))
	if !w.hasLink("svc-1") || !socket() || len(m.entrances) != 1 || m.entrances[0] != netip.MustParseAddr("100.64.0.9") {
		t.Fatalf("the document is not in force: %v, socket %v, entrances %v", w.linked, socket(), m.entrances)
	}
	// Its end comes by this computer's clock, without a word from the control plane.
	at = at.Add(11 * time.Minute)
	judged = 0
	m.EnforceEnds()
	if w.hasLink("svc-1") || judged == 0 {
		t.Error("a link outlived its end")
	}
	at = at.Add(-11 * time.Minute)
	m.EnforceEnds()
	if !w.hasLink("svc-1") {
		t.Error("a clock that was put right does not bring the link back")
	}
	apply(document(2))
	if w.hasLink("svc-1") || socket() || len(m.entrances) != 0 {
		t.Error("something is left after the links went")
	}
	apply(document(3, link))
	m.applyMu.Lock()
	err = m.failClosedLocked()
	m.applyMu.Unlock()
	if err != nil || w.hasLink("svc-1") || socket() || len(m.entrances) != 1 {
		t.Errorf("after the document became too old: %v, entrances %v", err, m.entrances)
	}

	// Under a signed list there are no links, and an entrance stays one.
	m.membership = &membershipGuard{}
	apply(document(4, link))
	if w.hasLink("svc-1") || socket() || len(m.entrances) != 1 {
		t.Errorf("under a signed list: %v, socket %v, entrances %v", w.linked, socket(), m.entrances)
	}
}
