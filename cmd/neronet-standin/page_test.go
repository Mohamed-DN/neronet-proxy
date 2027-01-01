package main

import (
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/standin"
)

func openPage(t *testing.T) *bench {
	b := newBench(t)
	b.put(1, nil)
	b.give(5, standin.KindPeople)
	return b
}

func TestTheNetworkGrantOpensNoPage(t *testing.T) {
	b := newBench(t)
	b.put(1, nil)
	// Even when the judge sends both halves.
	w := b.word(b.grant(5, standin.KindNetwork, 60))
	w.SharePeople = b.judgePeople
	b.take(w)
	if b.browser().do("GET", "/", nil) != 404 || b.browser().signIn(code(1)) != 404 {
		t.Fatal("a page with a network grant")
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.run.people != nil || b.run.sharePeople != "" {
		t.Fatal("the people box was opened")
	}
}

func TestThePageCanOnlyBlock(t *testing.T) {
	b := openPage(t)
	w := b.browser()
	if w.do("GET", "/", nil) != 200 || !strings.Contains(w.page, "Codice di blocco") || strings.Contains(w.page, "Device") || strings.Contains(w.page, "Ada") {
		t.Fatal(w.page)
	}
	if w.signIn(" "+strings.ToUpper("0000-0000-0000-0000-0000 0001")+"\n") != http.StatusSeeOther || w.do("GET", "/", nil) != 200 {
		t.Fatal(w.page)
	}
	for _, want := range []string{"Dispositivi", "Utenti", "Device 0", "Bruno &lt;b&gt;", "Il tuo account", "ancora 15 minuti"} {
		if !strings.Contains(w.page, want) {
			t.Errorf("no %q in %s", want, w.page)
		}
	}
	if strings.Contains(w.page, "<script") || strings.Contains(w.page, "style=") || strings.Contains(w.page, "Sblocca") {
		t.Error("something that does not belong here")
	}
	if w.block("person", "bruno") != http.StatusSeeOther || w.do("GET", "/?done", nil) != 200 || strings.Count(w.page, `"state">Bloccato`) != 2 {
		t.Fatal(w.page)
	}
	// Twice is once.
	if w.block("device", nodeKey(2)); w.block("person", "bruno") != http.StatusSeeOther {
		t.Fatal(w.page)
	}
	_, list := b.readList()
	if list.Last != 1 || list.Entries[0].Kind != "person" || list.Entries[0].ID != "bruno" || len(list.Entries[0].Devices) != 1 {
		t.Fatalf("%+v", list)
	}
	if b.browser().signIn(code(3)) != 401 {
		t.Fatal("a blocked person signs in")
	}
	for _, path := range []string{"/unblock", "/add", "/block/undo"} {
		if w.do("POST", path, url.Values{"id": {"bruno"}}) != 404 {
			t.Errorf("%s exists", path)
		}
	}
	if w.block("person", "ada") != 404 || w.block("person", "nobody") != 404 || w.block("rule", nodeKey(0)) != 404 {
		t.Error("something else than another person or a device was asked for")
	}
	english := b.browser()
	english.language = "de, en-GB;q=0.8, it;q=0.2"
	if english.do("GET", "/", nil); !strings.Contains(english.page, "Blocking code") {
		t.Fatal(english.page)
	}
}

// The content policy names the one style of the page by its hash: a page that a template had changed would come without it.
func TestTheStyleIsTheOneInThePolicy(t *testing.T) {
	w := openPage(t).browser()
	w.do("GET", "/", nil)
	_, rest, _ := strings.Cut(w.page, "<style>")
	style, _, _ := strings.Cut(rest, "</style>")
	hash := sha256.Sum256([]byte(style))
	if !strings.Contains(contentPolicy, "'sha256-"+base64.StdEncoding.EncodeToString(hash[:])+"'") {
		t.Fatal(contentPolicy)
	}
}

func TestABlockedPersonIsOut(t *testing.T) {
	b := openPage(t)
	ada, bruno := b.browser(), b.browser()
	ada.signIn(code(1))
	bruno.signIn(code(3))
	if bruno.do("GET", "/block?kind=device&id="+nodeKey(0), nil) != 200 {
		t.Fatal(bruno.page)
	}
	form := formField.FindStringSubmatch(bruno.page)[1]
	ada.block("person", "bruno")
	if status := bruno.do("POST", "/block", url.Values{"kind": {"device"}, "id": {nodeKey(0)}, "form": {form}}); status != 401 {
		t.Fatalf("%d", status)
	}
	if _, list := b.readList(); list.Last != 1 {
		t.Fatal("a blocked person went on blocking")
	}
}

func TestACodeOpensOnce(t *testing.T) {
	b := openPage(t)
	b.api.codes = newLimiter(allowance{1000, time.Minute}, allowance{1000, time.Minute})
	var wg sync.WaitGroup
	var mu sync.Mutex
	in := 0
	for range 20 {
		wg.Go(func() {
			w := b.browser()
			if w.signIn(code(1)) == http.StatusSeeOther {
				mu.Lock()
				in++
				mu.Unlock()
			}
		})
	}
	wg.Wait()
	if in != 1 {
		t.Fatalf("one code let %d in", in)
	}
}

func TestACodeCountsOnlyWhenItsUseIsWritten(t *testing.T) {
	b := openPage(t)
	write := b.store.write
	b.store.write = func(string, []byte, os.FileMode) error { return errors.New("disk full") }
	w := b.browser()
	if w.signIn(code(1)) != 500 || w.token != "" {
		t.Fatal("signed in with a use that is not written")
	}
	b.store.write = write
	if w.signIn(code(1)) != http.StatusSeeOther {
		t.Fatal(w.page)
	}
	b.store.write = func(string, []byte, os.FileMode) error { return errors.New("disk full") }
	if w.block("device", nodeKey(2)) != 500 || !strings.Contains(w.page, "Impossibile") {
		t.Fatal(w.page)
	}
	if status, _, list := b.beat(2); status != 200 || list.Last != 0 {
		t.Fatal("a block that is not written counts")
	}
	b.store.write = write
	w.block("device", nodeKey(2))
	if _, list := b.readList(); list.Last != 1 {
		t.Fatalf("%+v", list)
	}
}

func TestGuesses(t *testing.T) {
	b := openPage(t)
	w := b.browser()
	for i := range 5 {
		if got := w.signIn(code(100 + i)); got != 401 {
			t.Fatalf("guess %d: %d", i, got)
		}
	}
	if got := w.signIn(code(1)); got != 429 || !strings.Contains(w.page, "Troppi tentativi") {
		t.Fatalf("after five guesses: %d", got)
	}
	other := b.browser()
	other.from = "203.0.113.9:1"
	if got := other.signIn(code(1)); got != http.StatusSeeOther {
		t.Fatalf("somebody else pays for it: %d", got)
	}
	// From many addresses, and behind a router that names none.
	n := 0
	for i := range 400 {
		guess := b.browser()
		guess.from = "[2001:db8:" + strings.TrimLeft(nodeKey(i)[60:], "0") + "::1]:1"
		if i%2 == 0 {
			guess.from = "127.0.0.1:1"
		}
		if guess.signIn(code(1000+i)) == 401 {
			n++
		}
	}
	if n > 300 {
		t.Fatalf("%d guesses in no time", n)
	}
	b.wait(16 * time.Minute)
	if got := w.signIn(code(2)); got != http.StatusSeeOther {
		t.Fatalf("closed for ever: %d", got)
	}
}

func TestFormsOfOtherSites(t *testing.T) {
	b := openPage(t)
	w := b.browser()
	w.signIn(code(1))
	w.do("GET", "/block?kind=device&id="+nodeKey(2), nil)
	form := formField.FindStringSubmatch(w.page)[1]
	good := url.Values{"kind": {"device"}, "id": {nodeKey(2)}, "form": {form}}
	for name, h := range map[string]http.Header{
		"another site":      {"Origin": {"https://evil.example"}, "Sec-Fetch-Site": {"cross-site"}},
		"a sibling name":    {"Origin": {"https://standin.example"}, "Sec-Fetch-Site": {"same-site"}},
		"another origin":    {"Origin": {"https://evil.example"}, "Sec-Fetch-Site": {}},
		"no origin":         {"Origin": {}, "Sec-Fetch-Site": {}},
		"an origin of null": {"Origin": {"null"}, "Sec-Fetch-Site": {}},
		"plain http":        {"Origin": {"http://standin.example"}, "Sec-Fetch-Site": {}},
	} {
		w.header = h
		if got := w.do("POST", "/block", good); got != 403 {
			t.Errorf("%s: %d", name, got)
		}
		if got := w.signIn(code(2)); got != 403 {
			t.Errorf("%s signs in: %d", name, got)
		}
	}
	w.header = nil
	for name, form := range map[string]string{"no form": "", "another form": random()} {
		bad := url.Values{"kind": {"device"}, "id": {nodeKey(2)}, "form": {form}}
		if got := w.do("POST", "/block", bad); got != 401 {
			t.Errorf("%s: %d", name, got)
		}
		w.signIn(code(2))
	}
	if _, list := b.readList(); list.Last != 0 {
		t.Fatalf("%+v", list)
	}
}

func TestASessionEnds(t *testing.T) {
	b := openPage(t)
	w := b.browser()
	w.signIn(code(1))
	b.wait(14 * time.Minute)
	if w.do("GET", "/", nil); !strings.Contains(w.page, "Device 0") {
		t.Fatal(w.page)
	}
	b.wait(time.Minute)
	if w.do("GET", "/", nil); strings.Contains(w.page, "Device 0") || !strings.Contains(w.page, "Sessione scaduta") {
		t.Fatal(w.page)
	}
	b.tidy()
	if len(b.run.sessions) != 0 {
		t.Fatal("an ended session is kept")
	}
	w.signIn(code(2))
	w.do("GET", "/", nil)
	token := w.token
	if w.do("POST", "/sign-out", url.Values{"form": {formField.FindStringSubmatch(w.page)[1]}}) != http.StatusSeeOther {
		t.Fatal(w.page)
	}
	w.token = token
	if w.do("GET", "/", nil); strings.Contains(w.page, "Device 0") {
		t.Fatal("the session goes on after signing out")
	}
	// Back to the narrower grant: the page closes.
	b.give(5, standin.KindNetwork)
	if w.do("GET", "/", nil) != 404 {
		t.Fatal(w.page)
	}
}

// A device that home does not show is closed with its person. The page never names it, and only home reads its key.
func TestADeviceWithoutANameIsClosedWithItsPerson(t *testing.T) {
	b := newBench(t)
	b.unnamed, b.others = true, []string{nodeKey(3)}
	b.put(1, nil)
	b.give(5, standin.KindPeople)
	if status, _, _ := b.beat(3); status != 200 {
		t.Fatalf("before: %d", status)
	}
	w := b.browser()
	w.signIn(code(1))
	w.do("GET", "/", nil)
	seen := w.page
	w.do("GET", "/block?kind=person&id=bruno", nil)
	seen += w.page
	if status := w.do("GET", "/block?kind=device&id="+nodeKey(3), nil); status == 200 {
		t.Error("it can be asked for by its key")
	}
	if w.block("person", "bruno"); strings.Contains(seen+w.page, nodeKey(3)) {
		t.Error("the page shows it")
	}
	for i, want := range map[int]int{0: 200, 1: 200, 2: 401, 3: 401} {
		if status, _, _ := b.beat(i); status != want {
			t.Errorf("node %d gets %d", i, status)
		}
	}
	if _, list := b.readList(); !slices.Equal(list.Entries[0].Devices, []string{nodeKey(2), nodeKey(3)}) {
		t.Errorf("home reads %v", list.Entries[0].Devices)
	}
	for i, want := range map[int][]string{0: {nodeKey(2)}, 1: {nodeKey(2), nodeKey(3)}} {
		if _, _, list := b.beat(i); !slices.Equal(list.Entries[0].Devices, want) {
			t.Errorf("node %d is told %v", i, list.Entries[0].Devices)
		}
	}
	b.start()
	b.give(5, standin.KindPeople)
	if status, _, _ := b.beat(3); status != 401 {
		t.Errorf("after a restart: %d", status)
	}
}

func TestADeviceIsNotToldTheKeyOfOneItDoesNotKnow(t *testing.T) {
	b := openPage(t)
	w := b.browser()
	w.signIn(code(1))
	w.block("device", nodeKey(3))
	w.block("device", nodeKey(2))
	_, _, list := b.beat(0)
	if e := list.Entries; len(e) != 2 || e[0].ID != "" || len(e[0].Devices) != 0 || e[1].ID != nodeKey(2) {
		t.Errorf("%+v", list.Entries)
	}
	if _, whole := b.readList(); whole.Entries[0].ID != nodeKey(3) {
		t.Errorf("home reads %+v", whole.Entries)
	}
}
