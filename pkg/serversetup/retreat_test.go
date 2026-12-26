package serversetup

import (
	"slices"
	"strings"
	"testing"
)

// The command that copies is ended with the program, the container is not: it goes on and holds the volumes.
func TestTheOldServerIsBackBeforeTheCopiesGo(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		h, dir := livedIn(t, podman)
		h.hook = func(line string) {
			if strings.Contains(line, "diff -r") {
				h.refuse, h.reason = "volume rm", "volume is in use"
			}
		}
		h.loses = true
		i := at(t, dir, "v1.1.0", h)
		s := update(t, i)
		if s.Problem.Code != "update_lost" || h.serves() != Project || s.Record.Next != nil || s.Record.Copies != second || s.Note == nil || h.wrong != "" {
			t.Fatalf("%+v %+v %+v, %q serves; %s", s, s.Problem, s.Record, h.serves(), h.wrong)
		}
		h.hook = nil
		if s := update(t, i); s.Problem == nil || s.Problem.Code != "copies_left" || h.serves() != Project {
			t.Fatalf("an update began on what is left: %+v", s)
		}
		h.refuse, h.loses = "", false
		i = at(t, dir, "v1.1.0", h)
		if err := i.Settle(ctxOf(t)); err != nil {
			t.Fatal(err)
		}
		if s := finish(t, i); s.Phase != "ready" || s.Record.Copies != "" || h.volumes[second+"_postgres_data"] != "" {
			t.Fatalf("%+v, %v", s.Record, h.volumes)
		}
	})
}

func TestTheServerOfAPersonIsBackBeforeTheCopiesGo(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		m := oldMachine(t, podman)
		m.refuse = "diff -r|volume rm"
		dir := t.TempDir()
		i := openOn(t, dir, m)
		if err := i.TakeOver(ctxOf(t), "home"); err != nil {
			t.Fatal(err)
		}
		if s := finish(t, i); s.Phase != "failed" || s.Problem.Code != "copies_left" || !m.serves("home") || !i.Unsettled() {
			t.Fatalf("%+v %+v", s, s.Problem)
		}
		m.refuse = ""
		i = openOn(t, dir, m)
		if err := i.Settle(ctxOf(t)); err != nil {
			t.Fatal(err)
		}
		if s := finish(t, i); s.Phase != "new" || !m.serves("home") {
			t.Fatalf("%+v %+v", s, s.Problem)
		}
		for name := range m.volumes {
			if strings.HasPrefix(name, Project) {
				t.Errorf("%s is left", name)
			}
		}
	})
}

func TestALongMigrationIsWaitedFor(t *testing.T) {
	h, dir := livedIn(t, false)
	h.waits = 200
	if s := update(t, at(t, dir, "v1.1.0", h)); s.Phase != "ready" || h.waits != 0 {
		t.Errorf("%+v %+v", s, s.Problem)
	}
}

// opened is a version 1.1.0 that opened, was used, and then ended.
func opened(t *testing.T, podman bool) (*house, string, *Installer) {
	t.Helper()
	h, dir := livedIn(t, podman)
	h.stays = "opened"
	i := at(t, dir, "v1.1.0", h)
	if s := update(t, i); s.Phase != "failed" || s.Problem.Code != "update_open" {
		t.Fatalf("%+v %+v", s, s.Problem)
	}
	h.volumes[second+"_postgres_data"] += " later"
	return h, dir, i
}

func TestALaterVersionRepairsOneThatOpenedAndEnded(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		h, dir, _ := opened(t, podman)
		i := at(t, dir, "v1.2.0", h)
		if err := i.Settle(ctxOf(t)); err != nil {
			t.Fatal(err)
		}
		if s := finish(t, i); s.Phase != "ready" || s.Record.Version != "v1.2.0" || h.serves() != second || !strings.Contains(h.content(), "later") || h.wrong != "" {
			t.Errorf("%+v %+v, %q; %s", s, s.Problem, h.content(), h.wrong)
		}
	})
}

// The owner may give it up all the same. What was done in it is missing then, and nothing is deleted for a week. Also when
// the power goes at any moment.
func TestTheOwnerGivesUpAVersionThatOpened(t *testing.T) {
	t.Parallel()
	both(t, func(t *testing.T, podman bool) {
		for cut := 0; ; cut++ {
			h, dir, i := opened(t, podman)
			h.left = cut
			if err := i.GoBack(ctxOf(t)); err != nil {
				t.Fatal(err)
			}
			s, done := finish(t, i), !h.off
			if h.off {
				h.again(true, false)
				i = at(t, dir, "v1.1.0", h)
				if err := i.Settle(ctxOf(t)); err != nil {
					t.Fatal(err)
				}
				s = finish(t, i)
				if s.Record.Next != nil && !s.Record.Next.Back {
					continue // cut before anything was written down
				}
			}
			if s.Phase != "ready" || s.Record.Version != "v1.0.0" || h.serves() != Project || h.content() != "new first" || h.wrong != "" {
				t.Fatalf("cut %d: %+v %+v, %q serves; %s\n%s", cut, s, s.Problem, h.serves(), h.wrong, tale(h.said))
			}
			// The old database learns that time has passed before its backend can run, and before the new version goes.
			at := func(text string) int {
				return slices.IndexFunc(h.said, func(line string) bool { return strings.Contains(line, text) })
			}
			if !slices.Contains(h.settled, Project) || slices.Contains(h.settled, second) || at("UPDATE mesh_epochs") > at("rm --force --volumes ") {
				t.Fatalf("cut %d: time did not pass in the old database, or too late: %v\n%s", cut, h.settled, tale(h.said))
			}
			if l := s.Record.Leaving; l == nil || !l.Newer || s.Note == nil || s.Note.Code != "new_data_kept" || !strings.Contains(h.volumes[second+"_postgres_data"], "later") {
				t.Fatalf("cut %d: %+v, %+v", cut, l, s.Note)
			}
			if !done {
				continue
			}
			// The next update would delete it before its day.
			h.stays, h.left = "", -1
			if s := update(t, i); s.Problem == nil || s.Problem.Code != "old_data_waits" || !strings.Contains(h.volumes[second+"_postgres_data"], "later") {
				t.Fatalf("%+v", s)
			}
			if err := i.Update(ctxOf(t), true); err != nil {
				t.Fatal(err)
			}
			if s := finish(t, i); s.Phase != "ready" || h.serves() != second || h.content() != "new first" || h.wrong != "" {
				t.Errorf("%+v %+v, %q", s, s.Problem, h.content())
			}
			if cut < 10 {
				t.Errorf("only %d places to cut", cut)
			}
			return
		}
	})
}

// What nobody recognises is not deleted, and does not become the server.
func TestDataThatIsNotTheCopyIsLeftAlone(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		h, dir, _ := opened(t, podman)
		h.stays = ""
		h.ids[second+"_backend_data"] = ""
		i := at(t, dir, "v1.1.0", h)
		_ = i.Settle(ctxOf(t))
		if s := finish(t, i); s.Phase != "failed" || s.Problem.Code != "update_unknown" || !strings.Contains(h.volumes[second+"_postgres_data"], "later") || h.volumes[Project+"_postgres_data"] == "" {
			t.Fatalf("%+v %+v", s, s.Problem)
		}
		if err := i.GoBack(ctxOf(t)); err != nil {
			t.Fatal(err)
		}
		if s := finish(t, i); s.Phase != "ready" || h.serves() != Project || !strings.Contains(h.volumes[second+"_postgres_data"], "later") || h.wrong != "" {
			t.Errorf("%+v %+v; %s", s, s.Problem, h.wrong)
		}
	})
}

// A version that broke a day after its update can be replaced by the one that repairs it.
func TestAServerThatDoesNotComeUpIsUpdated(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		for _, fails := range []bool{true, false} {
			h, dir := livedIn(t, podman)
			h.broken, h.loses = true, fails
			for _, b := range h.boxes {
				if b.service == "backend" || b.service == "backup" {
					h.halt(b)
				}
			}
			s := update(t, at(t, dir, "v1.1.0", h))
			if fails && (s.Phase != "failed" || s.Problem.Code != "update_lost" || s.Record.Next != nil ||
				!slices.ContainsFunc(h.boxes, func(b *box) bool { return b.project == Project && b.service == "backend" && b.running })) {
				t.Errorf("%+v %+v", s, s.Problem)
			}
			if !fails && (s.Phase != "ready" || h.serves() != second || h.content() != "new first") || h.wrong != "" {
				t.Errorf("%+v %+v, %q; %s", s, s.Problem, h.content(), h.wrong)
			}
		}
	})
}

// Closing the program ends the command "stop", and not the stop: the old backend, which may take 25 seconds to end, is still
// healthy while the update goes back, and ends after that.
func TestAStopThatIsCarriedOutLate(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		for later := 1; later <= map[bool]int{false: 28, true: 14}[podman]; later++ {
			h, dir := livedIn(t, podman)
			at0 := 0
			var old *box
			h.hook = func(line string) {
				switch {
				case at0 == 0 && strings.HasPrefix(line, "stop --time 60 "):
					at0 = len(h.said)
					old = h.find(strings.Fields(line)[3])
					h.refuse, h.reason = "stop --time 60", "context canceled"
				case at0 > 0:
					h.refuse = ""
					if len(h.said) == at0+later {
						h.halt(old)
						old.stopped = true
					}
				}
			}
			i := at(t, dir, "v1.1.0", h)
			s := update(t, i)
			if at0 == 0 {
				t.Fatal("never stopped")
			}
			n := len(h.said) - at0
			if later > n {
				break
			}
			back := slices.ContainsFunc(h.boxes, func(b *box) bool { return b.project == Project && b.service == "backend" && b.running })
			if !back {
				t.Errorf("later %d of %d: serves %q, went back %v, unsettled %v", later, n, h.serves(), s.Record.WentBack != nil, i.Unsettled())
				h.again(true, false)
				t.Logf("   after a restart of the machine: serves %q", h.serves())
			}
		}
	})
}

// A server of before restarts was off because the engine alone had died, and its update fails: all of it runs again, the way
// in too, and the next time it comes back by itself.
func TestGoingBackEndsWhatLeftTheServerOff(t *testing.T) {
	h, dir := livedIn(t, false)
	if err := writeEnv(dir, Settings{Reach: Home, Address: "192.168.1.10"}, map[string]string{restartSetting: "unless-stopped"}); err != nil {
		t.Fatal(err)
	}
	dies := func() {
		for _, b := range h.boxes {
			b.stopped = b.stopped || b.running
		}
		h.again(false, false)
	}
	for _, b := range h.boxes {
		b.policy = "unless-stopped"
	}
	if dies(); h.serves() != "" {
		t.Fatal("the model starts what counts as stopped by hand")
	}
	h.refuse, h.reason = "check-update.js all", "no"
	if s := update(t, at(t, dir, "v1.1.0", h)); s.Phase != "failed" || code(s.Problem) != "update_check" || s.Record.Version != "v1.0.0" || s.Record.WentBack == nil {
		t.Fatalf("%+v %+v", s, s.Problem)
	}
	h.refuse = ""
	for _, when := range []string{"after going back", "after the engine died once more"} {
		if h.serves() != Project || len(h.boxes) != 6 {
			t.Fatalf("%s %q serves, %d containers", when, h.serves(), len(h.boxes))
		}
		for _, b := range h.boxes {
			if !b.running || b.policy != "always" {
				t.Errorf("%s: %+v", when, b)
			}
		}
		dies()
	}
}
