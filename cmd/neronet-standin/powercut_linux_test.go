package main

import (
	"net/http"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/internal/powercut"
	"github.com/sovereign/proxy/v4/pkg/standin"
)

// The power goes between the write and everything after it: what somebody was told is still true.
func TestWhatWasAnsweredSurvivesAPowerCut(t *testing.T) {
	// A box made later than a closing, and with a later number, says that home has read it. Any other leaves it unread, and
	// then it goes into the next list too.
	for name, read := range map[string]bool{"home has read what was closed before": true, "home has not read it": false} {
		t.Run(name, func(t *testing.T) { survivesPowerCuts(t, read) })
	}
}

func survivesPowerCuts(t *testing.T, read bool) {
	disk := powercut.New(t)
	last := uint64(0) // how many closings are in the newest list
	for round, cut := range []func(){disk.Cut, disk.CutNow} {
		b := benchIn(t, t.TempDir())
		b.dir = disk.Dir
		b.wait(time.Duration(round) * 2 * time.Second)
		b.start()
		number := b.memory.newest().Number + 1
		boxNumber := b.report(1).BoxNumber + 1
		if b.put(boxNumber, func(x *box) {
			x.Erase, x.SurvivalNumber = true, number
			if before := b.memory.newest().Entries; len(before) > 0 && !read {
				x.MadeAt = before[0].At
			}
		}) != 200 {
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

		if last++; read {
			last = 1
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
		if b.memory.newest().Number != number || b.memory.newest().last() != last || !b.memory.used(sum(one)) {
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
		if r := b.report(1); r.Stopped == nil || *r.Stopped != number || r.Last != last {
			t.Fatalf("the judge was told %d, and now %+v", number, r)
		}
	}
}
