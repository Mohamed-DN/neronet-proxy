package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/standin"
)

func TestNotAWordWithoutAGrant(t *testing.T) {
	b := newBench(t)
	if b.put(1, nil) != 200 {
		t.Fatal("home's box refused")
	}
	check := func(when string) {
		t.Helper()
		if _, runs := b.runs(); runs {
			t.Fatalf("%s: it stands in", when)
		}
		if status, _, _ := b.beat(0); status != http.StatusServiceUnavailable {
			t.Fatalf("%s: a device gets %d", when, status)
		}
		w := b.browser()
		if status := w.do("GET", "/", nil); status != 404 || !strings.Contains(w.page, "Pagina non trovata") || strings.Contains(w.page, "form") {
			t.Fatalf("%s: the page says %d %s", when, status, w.page)
		}
		if w.signIn(code(1)) != 404 {
			t.Fatalf("%s: a code was looked at", when)
		}
		if got := b.relay(); got != nil {
			t.Fatalf("%s: the relay gets %v", when, got)
		}
	}
	check("before any grant")

	now := b.clock().unix()
	other := b.grant(5, standin.KindNetwork, 60)
	other.ServerKey = judge
	forged := b.word(b.grant(5, standin.KindNetwork, 60))
	forged.Grant = must(standin.Sign(homeKey, standin.TypeGrant, b.grant(5, standin.KindNetwork, 60)))
	noShare := b.word(b.grant(5, standin.KindNetwork, 60))
	noShare.ShareNetwork = ""
	wrongShare := b.word(b.grant(5, standin.KindNetwork, 60))
	wrongShare.ShareNetwork = standin.NewShare()
	for name, w := range map[string]word{
		"a grant for another server":    b.word(other),
		"a grant of another signer":     forged,
		"a grant that is over":          b.word(&standin.Grant{Number: 5, Kind: standin.KindNetwork, ServerKey: own, IssuedAt: now - 3600, NotAfter: now - 1}),
		"a grant that ends in a moment": b.word(&standin.Grant{Number: 5, Kind: standin.KindNetwork, ServerKey: own, IssuedAt: now - 3500, NotAfter: now + 20}),
		"no half of the key":            noShare,
		"a wrong half of the key":       wrongShare,
		"a grant for home":              b.word(b.grant(4, standin.KindHome, 0)),
	} {
		b.take(w)
		check(name)
	}
	b.give(4, standin.KindNetwork)
	check("a number that belonged to home")
	b.give(5, standin.KindNetwork)
	b.start()
	b.give(5, standin.KindNetwork)
	if kind, runs := b.runs(); !runs || kind != standin.KindNetwork {
		t.Fatal("a good grant was not taken")
	}
}

func TestANumberOfHomeIsNoGrant(t *testing.T) {
	b := newBench(t)
	b.put(1, nil)
	b.take(b.word(b.grant(6, standin.KindHome, 0)))
	b.start()
	for _, n := range []uint64{5, 6} {
		if b.give(n, standin.KindNetwork); b.run != nil {
			t.Fatalf("number %d runs, and home had 6", n)
		}
	}
	if b.give(7, standin.KindNetwork); b.run == nil {
		t.Fatal("number 7 does not run")
	}
}

func TestAGrantFromBeforeTheBox(t *testing.T) {
	b := newBench(t)
	b.put(1, func(x *box) { x.SurvivalNumber = 9 })
	if b.give(8, standin.KindNetwork); b.run != nil {
		t.Fatal("home knew a higher number already")
	}
	if b.give(9, standin.KindNetwork); b.run == nil {
		t.Fatal("a box made during the survival closes it")
	}
}

func TestABoxThatIsNotInOrderOpensNothing(t *testing.T) {
	for name, change := range map[string]func(b *bench, n *standin.NetworkBox){
		"a state of another device":   func(b *bench, n *standin.NetworkBox) { n.Nodes[0].State = n.Nodes[1].State },
		"a state of another signer":   func(b *bench, n *standin.NetworkBox) { n.Nodes[0].State.Signature = n.Nodes[1].State.Signature },
		"no state":                    func(b *bench, n *standin.NetworkBox) { n.Nodes[0].State = nil },
		"one device twice":            func(b *bench, n *standin.NetworkBox) { n.Nodes = append(n.Nodes, n.Nodes[0]) },
		"a credential that is no sum": func(b *bench, n *standin.NetworkBox) { n.Nodes[0].CredentialSHA256 = "" },
		"nobody":                      func(b *bench, n *standin.NetworkBox) { n.Nodes = nil },
	} {
		b := newBench(t)
		n := b.networkBox()
		change(b, n)
		b.put(1, func(x *box) {
			x.Network = must(standin.SealPart(standin.KindNetwork, 1, b.judgeNetwork, b.ownNetwork, n))
		})
		b.give(5, standin.KindPeople)
		if _, runs := b.runs(); runs || b.report(1).Ready {
			t.Errorf("%s: it stands in", name)
		}
	}
}

func (b *bench) relay() *relayKeys {
	b.Helper()
	return relayFrom(b, "127.0.0.1:5")
}

func TestDevicesAreToldWhatHomeSignedAndWhereTheirPeersAre(t *testing.T) {
	b := newBench(t)
	b.put(1, nil)
	b.give(5, standin.KindNetwork)
	if _, first, list := b.beat(0); len(first.Live) != 0 || len(list.Entries) != 0 {
		t.Fatalf("%+v", first)
	}
	b.beat(3)
	_, second, _ := b.beat(1)
	if len(second.Live) != 1 || second.Live[0].PublicKey != nodeKey(0) || !slices.Equal(second.Live[0].Endpoints, []string{"192.0.2.1:51820"}) ||
		!slices.Equal(second.Live[0].RelayHomes, []string{"relay-1"}) {
		t.Fatalf("node 1 hears of %+v", second.Live)
	}
	if _, lonely, _ := b.beat(3); len(lonely.Live) != 0 {
		t.Fatalf("a device without peers hears of %+v", lonely.Live)
	}
	b.wait(liveFor)
	if _, later, _ := b.beat(1); len(later.Live) != 0 {
		t.Fatal("an address of five minutes ago is still told")
	}
}

func TestADeviceNeedsItsOwnCredential(t *testing.T) {
	b := newBench(t)
	b.put(1, nil)
	b.give(5, standin.KindNetwork)
	for name, credential := range map[string]string{
		"another device's": nodeCred(1), "none": "", "the one for home": "nnt1_" + sum("credential 0"),
		"in capitals": "nso1_" + strings.ToUpper(nodeCred(0)[5:]), "its hash": "nso1_" + sum(nodeCred(0)),
	} {
		if w := b.beatRaw(0, credential); w.Code != 401 || w.Body.Len() != 0 {
			t.Errorf("%s: %d %s", name, w.Code, w.Body)
		}
	}
	if w := b.beatRaw(77, nodeCred(77)); w.Code != 401 {
		t.Errorf("an unknown device gets %d", w.Code)
	}
	zero := "nso1_" + strings.Repeat("0", 64)
	if w := b.beatRaw(77, zero); w.Code != 401 {
		t.Errorf("an unknown device gets %d", w.Code)
	}
	if w := b.send("POST", "/v1/beat", []byte(`{"node_id":"node-0","nonce":"x"}`), http.Header{"Authorization": {"Bearer " + nodeCred(0)}}); w.Code != 400 {
		t.Errorf("a bad nonce gets %d", w.Code)
	}
}

func TestAGrantEndsByItself(t *testing.T) {
	b := newBench(t)
	b.put(1, nil)
	b.give(5, standin.KindPeople)
	w := b.browser()
	if w.signIn(code(1)) != http.StatusSeeOther {
		t.Fatal(w.page)
	}
	b.wait(59 * time.Minute)
	if _, runs := b.runs(); !runs {
		t.Fatal("over too early")
	}
	b.wait(31 * time.Second)
	if _, runs := b.runs(); runs {
		t.Fatal("goes on after the grant")
	}
	b.mu.Lock()
	if b.run != nil {
		t.Error("something opened is still there")
	}
	b.mu.Unlock()
	if w.do("GET", "/", nil) != 404 {
		t.Fatal("the page is still there")
	}
}

// The judge renews; nothing new is needed, and an older answer that comes late changes nothing.
func TestRenewalAndLateAnswers(t *testing.T) {
	b := newBench(t)
	b.put(1, nil)
	old := b.word(b.grant(5, standin.KindNetwork, 60))
	b.take(old)
	b.beat(0)
	b.wait(50 * time.Minute)
	b.beat(0)
	b.give(5, standin.KindNetwork)
	b.take(old)
	if _, beat, _ := b.beat(1); len(beat.Live) != 1 {
		t.Fatal("the renewal forgot where the devices are")
	}
	b.wait(50 * time.Minute)
	if _, runs := b.runs(); !runs {
		t.Fatal("the renewal did not count")
	}
	b.wait(10 * time.Minute)
	if _, runs := b.runs(); runs {
		t.Fatal("no end")
	}
}

func TestATurnedBackClockGivesNoTime(t *testing.T) {
	b := newBench(t)
	b.put(1, nil)
	b.give(5, standin.KindNetwork)
	start := time.Now()
	b.now = func() moment {
		return moment{steady: start.Add(61 * time.Minute), wall: start.Add(-5 * time.Hour).Round(0)}
	}
	if _, runs := b.runs(); runs {
		t.Fatal("the clock on the wall gave the grant more time")
	}
	b.start()
	b.give(5, standin.KindNetwork)
	b.now = func() moment { return moment{steady: time.Now(), wall: time.Now().Add(61 * time.Minute).Round(0)} }
	if _, runs := b.runs(); runs {
		t.Fatal("the sleep of the machine did not count")
	}
}

func TestTheJudgeTakesTheGrantBack(t *testing.T) {
	for name, w := range map[string]func(*bench) word{
		"no grant":     func(*bench) word { return word{Phase: "home"} },
		"home's grant": func(b *bench) word { return b.word(b.grant(6, standin.KindHome, 0)) },
		"a newer one that cannot be taken": func(b *bench) word {
			g := b.grant(7, standin.KindNetwork, 60)
			g.ServerKey = home
			return b.word(g)
		},
	} {
		b := newBench(t)
		b.put(1, nil)
		b.give(5, standin.KindNetwork)
		b.take(w(b))
		if _, runs := b.runs(); runs {
			t.Errorf("%s: goes on", name)
		}
	}
}

func TestStopComesInOrder(t *testing.T) {
	b := newBench(t)
	b.put(1, nil)
	b.give(5, standin.KindPeople)
	w := b.browser()
	w.signIn(code(1))
	if w.block("device", nodeKey(2)) != http.StatusSeeOther {
		t.Fatal(w.page)
	}
	stop := word{Phase: "closing", Number: 5, Stop: true}

	// Not written down: it serves nobody, and does not say "stopped" either.
	b.store.write = func(string, []byte, os.FileMode) error { return errors.New("disk full") }
	if b.take(stop) {
		t.Fatal("tells the judge something that a power cut would undo")
	}
	if _, runs := b.runs(); runs || b.report(1).Stopped != nil {
		t.Fatal("still there, or said to be stopped")
	}
	b.start()
	if b.report(1).Stopped != nil {
		t.Fatal("stopped without having written it")
	}
	if !b.take(stop) {
		t.Fatal("the judge is not told")
	}
	if r := b.report(1); r.Stopped == nil || *r.Stopped != 5 || r.Last != 1 {
		t.Fatalf("%+v", r)
	}
	// Again, and after a restart: the same answer, and the number never runs again.
	b.start()
	if r := b.report(1); r.Stopped == nil || *r.Stopped != 5 || r.Last != 1 {
		t.Fatalf("after a restart: %+v", r)
	}
	b.give(5, standin.KindPeople)
	if _, runs := b.runs(); runs {
		t.Fatal("a stopped number runs again")
	}
	if out, list := b.readList(); !out.Stopped || out.StandingIn || len(list.Entries) != 1 || out.Grant == nil {
		t.Fatalf("home reads %+v", out)
	}
	// An older stop is nobody's business, and one for a number that never began here is answered.
	b.give(7, standin.KindNetwork)
	if b.take(word{Phase: "closing", Number: 5, Stop: true}) {
		t.Fatal("an old stop was followed")
	}
	if _, runs := b.runs(); !runs {
		t.Fatal("an old stop ended a new number")
	}
	if !b.take(word{Phase: "closing", Number: 9, Stop: true}) {
		t.Fatal("no answer to a stop")
	}
	if r := b.report(1); *r.Stopped != 9 || r.Last != 0 {
		t.Fatalf("%+v", r)
	}

	// The judge still misses the end of an earlier list, and of one that never was here.
	for _, want := range []struct{ number, last uint64 }{{5, 1}, {3, 0}} {
		asks := word{Phase: "home", Number: 10, Stop: true, StopNumber: &want.number}
		if !b.take(asks) || b.take(asks) {
			t.Fatal("told more or less than once at once")
		}
		if r := b.report(1); *r.Stopped != want.number || r.Last != want.last {
			t.Fatalf("list %d: %+v", want.number, r)
		}
	}
	b.take(word{Phase: "home", Number: 10})
	if r := b.report(1); *r.Stopped != 9 {
		t.Fatalf("%+v", r)
	}
}

func TestARestartWaitsForTheJudge(t *testing.T) {
	b := newBench(t)
	b.put(1, nil)
	b.give(5, standin.KindPeople)
	w := b.browser()
	w.signIn(code(1))
	w.block("device", nodeKey(2))
	b.start()
	if _, runs := b.runs(); runs {
		t.Fatal("it remembers its grant")
	}
	if status, _, _ := b.beat(0); status != 503 {
		t.Fatalf("a device gets %d", status)
	}
	b.give(5, standin.KindPeople)
	if w.do("GET", "/", nil) != 200 || strings.Contains(w.page, "Device 0") {
		t.Fatal("the session of before counts")
	}
	if status, _, _ := b.beat(2); status != 401 {
		t.Fatalf("the blocked device gets %d", status)
	}
	if _, _, list := b.beat(0); list.Last != 1 || list.Entries[0].ID != nodeKey(2) {
		t.Fatalf("the list is %+v", list)
	}
	w = b.browser()
	if w.signIn(code(1)) != 401 {
		t.Fatal("a used code counts again after a restart")
	}
	w.signIn(code(2))
	w.block("device", nodeKey(3))
	if _, list := b.readList(); list.Last != 2 || list.Entries[1].N != 2 {
		t.Fatalf("numbers are used twice: %+v", list)
	}
}

func TestBoxesOnTheDisk(t *testing.T) {
	b := newBench(t)
	put := func(number uint64, want int) {
		t.Helper()
		if got := b.put(number, nil); got != want {
			t.Fatalf("box %d gets %d, want %d", number, got, want)
		}
	}
	for _, n := range []uint64{3, 4, 9, 10} {
		put(n, 200)
	}
	put(9, 409)
	put(1, 409)
	b.wait(time.Second)
	put(10, 409) // the same number with something else in it
	left := filepath.Join(b.dir, ".new-1")
	if err := os.WriteFile(left, []byte("half a box"), 0o600); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if _, err := os.Stat(left); err == nil {
			t.Error("what an interrupted write left is still there after a restart")
		}
	}()
	if got, _ := b.store.boxes(); !slices.Equal(got, []uint64{10, 9, 4}) {
		t.Fatalf("on the disk: %v", got)
	}
	if mode := fileMode(t, b.store.boxPath(10)); mode != 0o600 {
		t.Fatalf("mode %v", mode)
	}
	b.start()
	put(10, 409)
	if r := b.report(1); r.BoxNumber != 10 || !r.Ready {
		t.Fatalf("%+v", r)
	}
	body := b.boxBody(11, func(x *box) { x.Erase = true })
	for range 2 { // the second time home did not hear the answer
		if w := b.send("PUT", "/v1/box", body, nil); w.Code != 200 {
			t.Fatalf("%d %s", w.Code, w.Body)
		}
		if got, _ := b.store.boxes(); !slices.Equal(got, []uint64{11}) {
			t.Fatalf("after an erase: %v", got)
		}
	}

	foreign := must(standin.Sign(judgeKey, standin.TypeBox, &box{}))
	for name, raw := range map[string][]byte{
		"of another signer": fmt.Appendf(nil, `{"payload":%q,"signature":%q}`, foreign.Payload, foreign.Signature),
		"no envelope":       []byte("[]"),
		"without a share":   b.boxBody(12, func(x *box) { x.ShareNetwork = "" }),
		"a bad relay key":   b.boxBody(12, func(x *box) { x.RelayKeys = []string{"x"} }),
	} {
		if w := b.send("PUT", "/v1/box", raw, nil); w.Code != 401 && w.Code != 400 {
			t.Errorf("a box %s gets %d", name, w.Code)
		}
	}
	if got, _ := b.store.boxes(); !slices.Equal(got, []uint64{11}) {
		t.Fatalf("a refused box is on the disk: %v", got)
	}
}

func TestABoxThatCannotBeWrittenDoesNotCount(t *testing.T) {
	b := newBench(t)
	b.put(1, nil)
	b.store.write = func(string, []byte, os.FileMode) error { return errors.New("disk full") }
	if got := b.put(2, nil); got != http.StatusInsufficientStorage {
		t.Fatalf("%d", got)
	}
	if r := b.report(1); r.BoxNumber != 1 {
		t.Fatalf("%+v", r)
	}
}

func TestANewBoxCountsAtOnce(t *testing.T) {
	b := newBench(t)
	b.put(1, nil)
	b.give(5, standin.KindPeople)
	w := b.browser()
	w.signIn(code(1))
	b.beat(2)
	b.without[2] = true // home blocked it
	b.put(2, nil)
	if status, _, _ := b.beat(2); status != 401 {
		t.Fatalf("the device that home left out gets %d", status)
	}
	if _, beat, _ := b.beat(0); len(beat.Live) != 0 {
		t.Fatal("its address is still told")
	}
	if keys := b.relay(); slices.Contains(keys.Keys, nodeKey(2)) {
		t.Fatal("the relay still gets it")
	}
	if w.do("GET", "/", nil) != 200 || !strings.Contains(w.page, "Device 0") || strings.Contains(w.page, "Device 2") {
		t.Fatalf("the page after the new box: %s", w.page)
	}
}

// Home went dark between the two halves of a new setup.
func TestTheBoxBeforeOpensWithoutWhomTheNewestLeftOut(t *testing.T) {
	b := newBench(t)
	b.put(1, nil)
	oldNetwork, oldPeople := b.judgeNetwork, b.judgePeople
	b.judgeNetwork, b.ownNetwork, b.judgePeople, b.ownPeople = standin.NewShare(), standin.NewShare(), standin.NewShare(), standin.NewShare()
	b.without[1] = true
	b.put(2, nil)
	b.judgeNetwork, b.judgePeople = oldNetwork, oldPeople
	b.give(5, standin.KindPeople)
	if _, runs := b.runs(); !runs {
		t.Fatal("nothing opens")
	}
	if status, _, _ := b.beat(0); status != 200 {
		t.Fatalf("%d", status)
	}
	if status, _, _ := b.beat(1); status != 401 {
		t.Fatalf("a device that the newest box leaves out gets %d", status)
	}
	if b.browser().do("GET", "/", nil) != 404 {
		t.Fatal("people sign in with an old box")
	}
}

func TestReadyOnlyWithSomethingToStandInWith(t *testing.T) {
	b := newBench(t)
	if r := b.report(1); r.Ready || r.HeardHomeAt == 0 {
		t.Fatalf("without a box: %+v", r)
	}
	b.put(1, nil)
	if !b.report(1).Ready {
		t.Fatal("not ready with a box")
	}
	b.judgeNetwork = standin.NewShare()
	b.give(5, standin.KindNetwork)
	if b.report(1).Ready {
		t.Fatal("ready although the box does not open")
	}
}

func TestHeardHome(t *testing.T) {
	b := newBench(t)
	started := b.report(1).HeardHomeAt
	b.wait(10 * time.Minute)
	if b.report(1).HeardHomeAt != started {
		t.Fatal("heard without a word")
	}
	stranger := must(standin.Sign(judgeKey, standin.TypeStandInRequest, map[string]any{"counter": 9, "want": "list"}))
	if w := b.send("POST", "/v1/list", must(jsonOf(stranger)), nil); w.Code != 401 || b.report(1).HeardHomeAt != started {
		t.Fatal("a stranger passes for home")
	}
	b.readList()
	if got := b.report(1).HeardHomeAt; got < started+600 {
		t.Fatal("home was not heard")
	}
	b.wait(time.Minute)
	heard := b.report(1).HeardHomeAt
	if status, _ := b.homeAsks(`{"counter":1,"want":"list"}`); status != 409 || b.report(1).HeardHomeAt != heard {
		t.Fatal("an old request counts again")
	}
	b.start()
	if status, _ := b.homeAsks(`{"counter":1,"want":"list"}`); status != 409 {
		t.Fatal("an old request counts again after a restart")
	}
}

// What was closed under an earlier number and is not in the box yet stays closed.
func TestAnEarlierSurvivalThatHomeHasNotRead(t *testing.T) {
	b := newBench(t)
	b.put(1, nil)
	if out, list := b.readList(); list != nil || out.Number != 0 {
		t.Fatalf("a list before the first survival: %+v", out)
	}
	b.give(5, standin.KindPeople)
	w := b.browser()
	w.signIn(code(1))
	w.block("device", nodeKey(2))
	b.take(word{Phase: "closing", Number: 5, Stop: true})
	b.give(7, standin.KindNetwork)
	if status, _, _ := b.beat(2); status != 401 {
		t.Fatalf("it gets %d", status)
	}
	if _, _, list := b.beat(0); list.Number != 7 || list.Last != 0 {
		t.Fatalf("%+v", list)
	}
	b.give(7, standin.KindPeople)
	if _, _, list := b.beat(1); list.Last != 1 || list.Entries[0].ID != nodeKey(2) {
		t.Fatalf("a device that was off then does not hear of it: %+v", list)
	}
	out, _ := b.readList()
	if !slices.Equal(out.Numbers, []uint64{5, 7}) {
		t.Fatalf("lists %v", out.Numbers)
	}
	b.counter++
	if _, old := b.homeAsks(fmt.Sprintf(`{"counter":%d,"want":"list","number":5}`, b.counter)); old.Number != 5 || !old.Stopped || old.Grant == nil {
		t.Fatalf("%+v", old)
	}
	// Home has read only the later one, and its box says so.
	b.take(b.word(b.grant(8, standin.KindHome, 0)))
	b.wait(time.Minute)
	b.put(2, func(x *box) { x.SurvivalNumber = 5 })
	b.give(9, standin.KindNetwork)
	if status, _, _ := b.beat(2); status == 200 {
		t.Fatal("it is let in, and home has not read that it was closed")
	}
	// Home has read both, commanded, and lifted the block.
	b.take(b.word(b.grant(10, standin.KindHome, 0)))
	b.wait(time.Minute)
	b.put(3, func(x *box) { x.SurvivalNumber = 10 })
	b.give(11, standin.KindNetwork)
	if status, _, _ := b.beat(2); status != 200 {
		t.Fatalf("home let it in again, and it gets %d", status)
	}
}

func TestTheProofOfTheWiderGrantIsKept(t *testing.T) {
	b := newBench(t)
	b.put(1, nil)
	kindOf := func() standin.Kind {
		t.Helper()
		out, _ := b.readList()
		var g standin.Grant
		if err := standin.Open(judge, standin.TypeGrant, out.Grant, &g); err != nil {
			t.Fatal(err)
		}
		return g.Kind
	}
	b.give(5, standin.KindNetwork)
	if kindOf() != standin.KindNetwork {
		t.Fatal("not the grant that runs")
	}
	b.give(5, standin.KindPeople)
	b.wait(2 * time.Hour)
	if b.start(); kindOf() != standin.KindPeople {
		t.Fatal("home cannot check what was closed")
	}
	b.give(5, standin.KindNetwork)
	if kindOf() != standin.KindPeople {
		t.Fatal("home cannot check what was closed")
	}
}

func TestAMemoryThatCannotBeReadIsNotForgotten(t *testing.T) {
	for _, content := range []string{"", "{", `{"lists":[{"number":5,"entries":[{"n":2}]}]}`, `{"lists":[{"number":5},{"number":5}]}`} {
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, "memory.json"), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := newServer(ownKey, home, judge, newStore(dir), thisMoment, t.Logf); err == nil {
			t.Errorf("%q: started with nothing closed", content)
		}
	}
}

// Home forgets the codes once it commands again, because one may have been used. So those of a box from before count no more in
// the next survival, unless home has said nothing since: then it has forgotten none, and the used ones are known here.
func TestCodesEndOnceHomeHasSpoken(t *testing.T) {
	again := func(b *bench, number uint64) {
		b.take(word{Phase: "closing", Number: number, Stop: true})
		b.give(number+2, standin.KindPeople)
	}
	opens := func(b *bench, want bool, codes ...int) {
		b.Helper()
		for _, n := range codes {
			if got := b.browser().signIn(code(n)) == http.StatusSeeOther; got != want {
				b.Errorf("code %d opens the page: %v", n, got)
			}
		}
	}
	for what, c := range map[string]struct {
		between func(*bench)
		want    bool
	}{
		"nothing":                 {func(*bench) {}, true},
		"home asked for the list": {func(b *bench) { b.readList() }, false},
		"home asked with an old counter": {func(b *bench) {
			b.homeCounter = 1 << 40
			if status, _ := b.homeAsks(`{"counter":1,"want":"list"}`); status != 409 {
				b.Fatal(status)
			}
		}, false},
		"home asked for something else": {func(b *bench) {
			if status, _ := b.homeAsks(`{"counter":900,"want":"tea"}`); status != 400 {
				b.Fatal(status)
			}
		}, false},
		"a newer box": {func(b *bench) { b.put(2, func(x *box) { x.SurvivalNumber = 4 }) }, false},
		"a box that is too old": {func(b *bench) {
			if status := b.put(1, nil); status != 409 {
				b.Fatal(status)
			}
		}, false},
		"somebody else": {func(b *bench) {
			e := must(standin.Sign(ownKey, standin.TypeStandInRequest, json.RawMessage(`{"counter":900,"want":"list"}`)))
			if w := b.send("POST", "/v1/list", must(json.Marshal(e)), nil); w.Code != 401 {
				b.Fatal(w.Code)
			}
		}, true},
	} {
		t.Run(what, func(t *testing.T) {
			b := newBench(t)
			b.put(1, nil)
			b.give(5, standin.KindPeople)
			opens(b, true, 1)
			b.wait(time.Second)
			c.between(b)
			again(b, 5)
			b.start() // a power cut between the two
			b.give(7, standin.KindPeople)
			opens(b, false, 1)
			opens(b, c.want, 2)
			again(b, 7)
			opens(b, false, 1, 2)
			opens(b, c.want, 3)
			// The codes of a box made afterwards count.
			b.put(3, func(x *box) { x.SurvivalNumber = 10 })
			opens(b, false, 1)
		})
	}
}

// Another box under the same number, as a server sends it that was loaded from a backup.
func TestCodesOfAnotherBoxWithTheSameNumberDoNotCount(t *testing.T) {
	b := newBench(t)
	b.put(1, nil)
	b.give(5, standin.KindPeople)
	b.take(word{Phase: "closing", Number: 5, Stop: true})
	b.wait(time.Second)
	if err := os.WriteFile(filepath.Join(b.store.dir, "box-1.json"), b.boxBody(1, nil), 0o600); err != nil {
		t.Fatal(err)
	}
	b.start()
	b.give(7, standin.KindPeople)
	if w := b.browser(); w.signIn(code(2)) == http.StatusSeeOther {
		t.Fatal("a code opened the page")
	}
}

// Home hears nothing that the disk does not know: after a power cut the codes would count again.
func TestHomeGetsNoAnswerWhenItsWordCannotBeKept(t *testing.T) {
	b := newBench(t)
	b.put(1, nil)
	b.give(5, standin.KindPeople)
	write := b.store.write
	b.store.write = func(string, []byte, os.FileMode) error { return errors.New("full") }
	if status, _ := b.homeAsks(`{"counter":900,"want":"list"}`); status != http.StatusInsufficientStorage {
		t.Errorf("the list: %d", status)
	}
	if status := b.put(2, nil); status != http.StatusInsufficientStorage {
		t.Errorf("a box: %d", status)
	}
	b.store.write = write
	if b.memory.SheetBox == "" {
		t.Error("it forgot what the disk remembers")
	}
}

// Who was closed in the survival before stays closed, and so do their codes.
func TestTheCodesOfWhoWasClosedBeforeStayShut(t *testing.T) {
	b := newBench(t)
	b.put(1, nil)
	b.give(5, standin.KindPeople)
	w := b.browser()
	w.signIn(code(1))
	if got := w.block("person", "bruno"); got != http.StatusSeeOther {
		t.Fatal(got)
	}
	b.take(word{Phase: "closing", Number: 5, Stop: true})
	b.give(7, standin.KindPeople)
	if w := b.browser(); w.signIn(code(3)) == http.StatusSeeOther {
		t.Fatal("a code of somebody who was closed opened the page")
	}
	if w := b.browser(); w.signIn(code(2)) != http.StatusSeeOther {
		t.Fatal("nobody can go on blocking")
	}
}

// Home has to read also the list of a survival in which nothing was closed, or the judge counts it as unread for good.
func TestAnEmptyListOfAnEarlierSurvivalCanBeRead(t *testing.T) {
	b := newBench(t)
	b.put(1, nil)
	b.give(5, standin.KindNetwork)
	b.take(word{Phase: "closing", Number: 5, Stop: true})
	b.give(7, standin.KindNetwork)
	b.counter++
	if _, out := b.homeAsks(fmt.Sprintf(`{"counter":%d,"want":"list","number":5}`, b.counter)); out.Number != 5 || !out.Stopped || out.List == nil {
		t.Fatalf("%+v", out)
	}
	b.counter++
	if _, out := b.homeAsks(fmt.Sprintf(`{"counter":%d,"want":"list","number":9}`, b.counter)); out.List != nil || out.Stopped {
		t.Fatalf("a survival that is still to come: %+v", out)
	}
}
