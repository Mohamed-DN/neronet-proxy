package main

import (
	"net/http"
	"testing"

	"github.com/sovereign/proxy/v4/internal/powercut"
	"github.com/sovereign/proxy/v4/pkg/standin"
)

// The power goes between the write and everything after it: what somebody was told is still true.
func TestWhatWasAnsweredSurvivesAPowerCut(t *testing.T) {
	disk := powercut.New(t)
	// What was closed in the first round and home has not read goes into the list of the second.
	for _, cut := range []func(){disk.Cut, disk.CutNow} {
		b := benchIn(t, t.TempDir())
		b.dir = disk.Dir
		b.start()
		number := b.memory.newest().Number + 1
		boxNumber := b.report(1).BoxNumber + 1
		if b.put(boxNumber, func(x *box) { x.Erase, x.SurvivalNumber = true, number }) != 200 {
			t.Fatal("box")
		}
		cut()
		b.start()
		if r := b.report(1); r.BoxNumber != boxNumber || !r.Ready {
			t.Fatalf("the box is gone: %+v", r)
		}
		if left, _ := b.store.boxes(); len(left) != 1 {
			t.Fatalf("erased boxes are back: %v", left)
		}

		b.give(number, standin.KindPeople)
		w, one := b.browser(), code(1+int(number-1))
		if w.signIn(one) != http.StatusSeeOther {
			t.Fatal(w.page)
		}
		if w.block("device", nodeKey(int(number))) != http.StatusSeeOther {
			t.Fatal(w.page)
		}
		cut()
		b.start()
		if b.memory.newest().last() != number || !b.memory.used(sum(one)) {
			t.Fatalf("after the cut: %+v", b.memory)
		}
		b.give(number, standin.KindPeople)
		if b.browser().signIn(one) != 401 {
			t.Fatal("a code opens twice")
		}
		if !b.take(word{Phase: "closing", Number: number, Stop: true}) {
			t.Fatal("no stop")
		}
		cut()
		b.start()
		if r := b.report(1); r.Stopped == nil || *r.Stopped != number || r.Last != number {
			t.Fatalf("the judge was told %d, and now %+v", number, r)
		}
	}
}
