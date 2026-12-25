package meshnode

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
)

func packList(t *testing.T, text string) (hash string, packed []byte) {
	t.Helper()
	var b bytes.Buffer
	z := gzip.NewWriter(&b)
	if _, err := z.Write([]byte(text)); err != nil {
		t.Fatal(err)
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:]), b.Bytes()
}

// shelf stands in for the control plane.
type shelf struct {
	lists map[string][]byte
	asked int
}

func (s *shelf) fetch(_ context.Context, hash string) ([]byte, error) {
	s.asked++
	if l, ok := s.lists[hash]; ok {
		return l, nil
	}
	return nil, errors.New("not here")
}

func filterSays(t *testing.T, n *nameFilter, want string) {
	t.Helper()
	if got := n.report(); got == nil || got.State != want {
		t.Fatalf("state %+v, want %q", got, want)
	}
}

func TestNameFilterFetchesAListOnceAndKeepsIt(t *testing.T) {
	dir := filepath.Join(t.TempDir(), nameListDir)
	ads, packed := packList(t, "ads.example\ntracker.example\n")
	s := &shelf{lists: map[string][]byte{ads: packed}}
	n := newNameFilter(dir, s.fetch)
	if n.report() != nil || n.now().Lists.Len() != 0 {
		t.Fatal("a node without a filter filters or reports")
	}
	wanted := &control.NameFilter{Lists: []string{ads}, Allowed: []string{"ads.example"}}
	n.set(wanted)
	filterSays(t, n, "loading")
	if err := n.load(t.Context()); err != nil {
		t.Fatal(err)
	}
	filterSays(t, n, "on")
	if l := n.now().Lists; n.report().Entries != 2 || !l.Blocks("a.tracker.example") || l.Blocks("ads.example") {
		t.Error("the list or its exception does not hold")
	}

	// Other exceptions hold at once, without the list.
	n.set(&control.NameFilter{Lists: []string{ads}})
	if !n.now().Lists.Blocks("ads.example") {
		t.Error("an exception that was taken back still holds")
	}

	// After a restart the list on the disk is enough.
	again := newNameFilter(dir, s.fetch)
	again.set(wanted)
	if err := again.load(t.Context()); err != nil {
		t.Fatal(err)
	}
	if s.asked != 1 {
		t.Errorf("the control plane was asked %d times, want once", s.asked)
	}

	again.set(&control.NameFilter{})
	filterSays(t, again, "loading") // the control plane has no list yet
	if err := again.load(t.Context()); err != nil {
		t.Fatal(err)
	}
	filterSays(t, again, "loading")

	again.set(nil)
	if again.now().Lists.Len() != 0 || again.report() != nil {
		t.Error("a filter that was switched off still filters")
	}
	if err := again.load(t.Context()); err != nil {
		t.Fatal(err)
	}
	if left, _ := os.ReadDir(dir); len(left) != 0 {
		t.Errorf("%d lists left on the disk that nothing uses", len(left))
	}
}

func TestNameFilterKeepsWhatItHasWhenANewerListCannotBeHad(t *testing.T) {
	old, packed := packList(t, "ads.example\n")
	s := &shelf{lists: map[string][]byte{old: packed}}
	n := newNameFilter(filepath.Join(t.TempDir(), nameListDir), s.fetch)

	missing, other := packList(t, "more.example\n")
	n.set(&control.NameFilter{Lists: []string{missing}})
	if n.load(t.Context()) == nil {
		t.Fatal("a list that is not there was loaded")
	}
	filterSays(t, n, "failed")

	n.set(&control.NameFilter{Lists: []string{old}})
	if err := n.load(t.Context()); err != nil {
		t.Fatal(err)
	}
	n.set(&control.NameFilter{Lists: []string{missing}})
	if n.load(t.Context()) == nil {
		t.Fatal("a list that is not there was loaded")
	}
	filterSays(t, n, "old")
	if !n.now().Lists.Blocks("ads.example") {
		t.Error("the list before is gone")
	}

	s.lists[missing] = other
	if err := n.load(t.Context()); err != nil {
		t.Fatal(err)
	}
	filterSays(t, n, "on")
	if l := n.now().Lists; !l.Blocks("more.example") || l.Blocks("ads.example") {
		t.Error("the newer list does not hold")
	}
}

func TestNameFilterRefusesAListThatIsNotTheOneNamed(t *testing.T) {
	hash, _ := packList(t, "ads.example\n")
	_, other := packList(t, "bank.example\n")
	for name, body := range map[string][]byte{"another text": other, "no gzip": []byte("ads.example\n"), "half of it": other[:len(other)-6]} {
		n := newNameFilter(filepath.Join(t.TempDir(), nameListDir), (&shelf{lists: map[string][]byte{hash: body}}).fetch)
		n.set(&control.NameFilter{Lists: []string{hash}})
		if err := n.load(t.Context()); err == nil || n.now().Lists.Len() != 0 {
			t.Errorf("%s was taken", name)
		}
	}
	n := newNameFilter(t.TempDir(), (&shelf{}).fetch)
	n.set(&control.NameFilter{Lists: []string{"../../etc/passwd"}})
	if n.load(t.Context()) == nil {
		t.Error("a name that is no hash was taken for a list")
	}
}

func TestNameFilterTakesOnlyAResolverOfAHomeNetwork(t *testing.T) {
	for at, want := range map[string]bool{
		"192.168.1.5:53": true, "10.0.0.2:5353": true, "172.16.3.4:53": true,
		"127.0.0.1:53": false, "100.100.100.100:53": false, "100.64.0.1:53": false, "9.9.9.9:53": false, "169.254.1.1:53": false,
		"[fd00::1]:53": false, "192.168.1.5:0": false, "192.168.1.5": false, "adguard.home:53": false,
	} {
		n := newNameFilter(t.TempDir(), (&shelf{}).fetch)
		n.set(&control.NameFilter{Resolver: at})
		if got := n.now().Own != nil; got != want {
			t.Errorf("%s: used %v, want %v", at, got, want)
		}
		if !want {
			filterSays(t, n, "refused")
		}
	}
}

func TestNameFilterRemembersTheResolverOfTheHomeAcrossDocuments(t *testing.T) {
	n := newNameFilter(t.TempDir(), (&shelf{}).fetch)
	n.set(&control.NameFilter{Resolver: "192.168.1.5:53"})
	own := n.now().Own
	filterSays(t, n, "loading")
	own.Note(false, time.Now())
	n.set(&control.NameFilter{Resolver: "192.168.1.5:53"})
	if n.now().Own != own {
		t.Error("a new document made the node forget that the filter is silent")
	}
	filterSays(t, n, "silent")
	own.Note(true, time.Now())
	filterSays(t, n, "on")
}

func TestNameFilterRunsWhenADocumentComes(t *testing.T) {
	hash, packed := packList(t, "ads.example\n")
	n := newNameFilter(filepath.Join(t.TempDir(), nameListDir), (&shelf{lists: map[string][]byte{hash: packed}}).fetch)
	go n.run(t.Context())
	n.set(&control.NameFilter{Lists: []string{hash}})
	for end := time.Now().Add(10 * time.Second); n.now().Lists.Len() == 0; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("the list was not loaded")
		}
	}
}
