package serversetup

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func gatewaysOf(h *house) []string {
	var all []string
	for _, b := range h.boxes {
		if b.service == "gateway" && b.running {
			all = append(all, b.project)
		}
	}
	return all
}

// Whoever closed the page of the guide opens the program again. The second one must do nothing to an update of the first.
func TestOnlyOneProgramLooksAfterAFolder(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "server")
	first, err := Take(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := first.Tell("http://127.0.0.1:1/#key"); err != nil {
		t.Fatal(err)
	}
	if _, err := Take(dir); !errors.Is(err, ErrOpenAlready) {
		t.Fatalf("a second one: %v", err)
	}
	if at := OpenAt(dir); at != "http://127.0.0.1:1/#key" {
		t.Errorf("it is open at %q", at)
	}
	first.Release()
	if at := OpenAt(dir); at != "" {
		t.Errorf("the address stays: %q", at)
	}
	second, err := Take(dir)
	if err != nil {
		t.Fatalf("after the first: %v", err)
	}
	second.Release()
	i := &Installer{}
	if err := i.Rest(); err != nil {
		t.Fatal(err)
	}
	if code(i.begin("update")) != "busy" || code(i.Rest()) != "busy" {
		t.Error("a program that gave the folder away still works in it")
	}
}

// The power goes after the new version has opened and before that is written down. Somebody uses it, and then starts the old
// containers by hand: what was saved in the new one must not go, nor what was saved in the old one since.
func TestWhatWasSavedAfterTheOpeningStays(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		h, dir := livedIn(t, podman)
		h.hook = func(line string) {
			if strings.Contains(line, second+" --profile backup up") {
				h.left = 0
			}
		}
		update(t, at(t, dir, "v1.1.0", h))
		h.hook = nil
		h.again(true, false)
		if h.serves() != second || !h.used("in the new one") {
			t.Fatalf("%q serves", h.serves())
		}
		for _, b := range h.boxes {
			if b.project == Project && slices.Contains(core, b.service) {
				h.launch(b)
			}
		}
		h.volumes[Project+"_postgres_data"] += " in the old one"
		i := at(t, dir, "v1.1.0", h)
		for range 2 {
			if err := i.Settle(ctxOf(t)); err != nil {
				t.Fatal(err)
			}
			s := finish(t, i)
			if s.Phase != "ready" || s.Record.Version != "v1.1.0" || s.Note == nil || s.Note.Code != "old_used_too" {
				t.Fatalf("%+v %+v %+v", s, s.Problem, s.Note)
			}
			if h.serves() != second || !strings.Contains(h.content(), "in the new one") || !strings.Contains(h.volumes[Project+"_postgres_data"], "in the old one") {
				t.Fatalf("%q serves with %q, the old one has %q", h.serves(), h.content(), h.volumes[Project+"_postgres_data"])
			}
			if err := i.Copy(ctxOf(t)); err != nil {
				t.Fatal(err)
			}
			finish(t, i)
			i = at(t, dir, "v1.1.0", h)
		}
		// The next update needs the names, and asks before it deletes what was promised to stay.
		i = at(t, dir, "v1.2.0", h)
		if s := update(t, i); s.Problem == nil || s.Problem.Code != "old_data_waits" {
			t.Fatalf("%+v", s)
		}
		if err := i.Update(ctxOf(t), true); err != nil {
			t.Fatal(err)
		}
		if s := finish(t, i); s.Phase != "ready" || s.Record.Version != "v1.2.0" {
			t.Errorf("the next one: %+v %+v", s, s.Problem)
		}
	})
}

// A version that opened and then stopped working is put right by a newer one, on its data, after a backup.
func TestANewerProgramRepairsAVersionThatOpened(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		h, dir := livedIn(t, podman)
		h.stays = "opened"
		if s := update(t, at(t, dir, "v1.1.0", h)); s.Problem == nil || s.Problem.Code != "update_open" {
			t.Fatalf("%+v %+v", s, s.Problem)
		}
		from := len(h.said)
		i := at(t, dir, "v1.1.1", h)
		if err := i.Settle(ctxOf(t)); err != nil {
			t.Fatal(err)
		}
		s := finish(t, i)
		if s.Phase != "ready" || s.Record.Version != "v1.1.1" || h.serves() != second || !strings.Contains(h.content(), "first") || h.wrong != "" {
			t.Fatalf("%+v %+v, %q serves with %q; %s\n%s", s, s.Problem, h.serves(), h.content(), h.wrong, tale(h.said))
		}
		saved := slices.IndexFunc(h.said[from:], func(l string) bool { return strings.HasSuffix(l, "neronet-backup once") })
		anew := slices.IndexFunc(h.said[from:], func(l string) bool { return strings.HasPrefix(l, second+" up ") })
		if saved < 0 || saved > anew {
			t.Error("its data was not saved first")
		}
	})
}

// The program of before lies beside the new one, and somebody opens it in the middle.
func TestAnOlderProgramLeavesAnUpdateAlone(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		h, dir := livedIn(t, podman)
		h.hook = func(line string) {
			if strings.Contains(line, "echo checked") {
				h.left = 1
			}
		}
		update(t, at(t, dir, "v1.1.0", h))
		h.hook = nil
		h.again(true, false)
		before, _ := os.ReadFile(filepath.Join(dir, overlay))
		older := at(t, dir, "v1.0.0", h)
		_ = older.Settle(ctxOf(t))
		if s := finish(t, older); s.Problem == nil || s.Problem.Code != "older_program" {
			t.Fatalf("%+v %+v", s, s.Problem)
		}
		if after, _ := os.ReadFile(filepath.Join(dir, overlay)); string(after) != string(before) {
			t.Error("it wrote its own files")
		}
		i := at(t, dir, "v1.1.0", h)
		_ = i.Settle(ctxOf(t))
		if s := finish(t, i); s.Phase != "ready" || (s.Record.Version == "v1.1.0") != (h.serves() == second) || h.serves() == "" || h.wrong != "" {
			t.Fatalf("%+v %+v; %s", s, s.Problem, h.wrong)
		}
		if podman { // there the old server came back with the machine, and stays
			return
		}
		older = at(t, dir, "v1.0.0", h)
		if got := code(older.SetExit(ctxOf(t), true)); got != "older_program" {
			t.Errorf("then it changes the server: %q", got)
		}
	})
}

// Many machines clean up their containers every week, and those of the old server are stopped during an update.
func TestTheOldServerComesBackWithoutItsContainers(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		for _, closed := range []bool{false, true} {
			h, dir := livedIn(t, podman)
			i := at(t, dir, "v1.1.0", h)
			h.refuse = "check-update.js all"
			h.hook = func(line string) {
				if strings.Contains(line, "check-update.js all") {
					h.hook = nil
					h.boxes = slices.DeleteFunc(h.boxes, func(b *box) bool { return !b.running && b.project == Project })
					if closed {
						if err := i.CloseAccess(ctxOf(t)); err != nil {
							t.Error(err)
						}
					}
				}
			}
			s := update(t, i)
			if s.Problem == nil || s.Problem.Code != "update_check" || h.serves() != Project || h.content() != "new first" || closed == (len(gatewaysOf(h)) > 0) || h.wrong != "" {
				t.Fatalf("closed %v: %+v %+v, %q serves with %q; %s\n%s", closed, s, s.Problem, h.serves(), h.content(), h.wrong, tale(h.said))
			}
			h.again(true, false)
			if h.serves() != Project {
				t.Error("and it does not start with the machine")
			}
		}
	})
}

// An owner who is away comes in through the gateway, also to look after a cut.
func TestTheWayInComesBackAfterACut(t *testing.T) {
	t.Parallel()
	both(t, func(t *testing.T, podman bool) {
		var without []string
		for cut := 0; ; cut++ {
			h, dir := livedIn(t, podman)
			h.left = cut
			update(t, at(t, dir, "v1.1.0", h))
			if !h.off {
				break
			}
			last := h.said[len(h.said)-1]
			if h.again(true, false); len(gatewaysOf(h)) == 0 {
				without = append(without, last)
			}
		}
		if len(without) > 6 {
			t.Errorf("no gateway after a cut at %d moments:\n%s", len(without), tale(without))
		}
	})
}

// "All access is closed" has to be true: whenever it was said, whatever ran, and wherever the power went.
func TestClosedStaysClosed(t *testing.T) {
	reopened := func(t *testing.T, h *house, dir, version string) *Installer {
		t.Helper()
		h.hook, h.refuse = nil, ""
		h.again(true, false)
		i := at(t, dir, version, h)
		if !i.Status().Closing {
			t.Error("the page says that it is closed before anybody looked")
		}
		if err := i.Settle(ctxOf(t)); err != nil {
			t.Fatal(err)
		}
		if s := finish(t, i); s.Phase != "ready" || s.Closing || !s.Record.Closed || len(gatewaysOf(h)) > 0 || h.serves() == "" {
			t.Fatalf("%+v %+v, gateways %v, %q serves", s, s.Problem, gatewaysOf(h), h.serves())
		}
		return i
	}
	both(t, func(t *testing.T, podman bool) {
		// A cut at each moment of closing.
		for cut := range 12 {
			h, dir := livedIn(t, podman)
			i := at(t, dir, "v1.0.0", h)
			h.left = cut
			err := i.CloseAccess(ctxOf(t))
			if (err == nil) == i.Status().Closing {
				t.Fatalf("cut %d: %v, and the page says closing %v", cut, err, i.Status().Closing)
			}
			// As soon as something is taken away it has been written down, and then nothing of it may start by itself.
			if taking := slices.ContainsFunc(h.said, func(line string) bool { return strings.HasPrefix(line, "rm --force") }); taking && !podman {
				h.again(true, false)
				if len(gatewaysOf(h)) > 0 {
					t.Fatalf("cut %d: it is closed, and a gateway starts with the machine", cut)
				}
			}
			reopened(t, h, dir, "v1.0.0")
		}
		// Closed once more while it is being opened.
		h, dir := livedIn(t, podman)
		i := at(t, dir, "v1.0.0", h)
		if err := i.CloseAccess(ctxOf(t)); err != nil {
			t.Fatal(err)
		}
		h.hook = func(line string) {
			if strings.HasPrefix(line, Project+" logs") {
				h.hook = nil
				if err := i.CloseAccess(ctxOf(t)); err != nil {
					t.Error(err)
				}
			}
		}
		if err := i.OpenAccess(ctxOf(t)); err != nil {
			t.Fatal(err)
		}
		if s := finish(t, i); !s.Record.Closed || len(gatewaysOf(h)) > 0 {
			t.Fatalf("%+v, gateways %v", s, gatewaysOf(h))
		}
		// Closed while an update starts the gateway, and then something fails or the power goes.
		for _, refuse := range []string{second + " --profile backup up", ""} {
			for cut := range 8 {
				h, dir := livedIn(t, podman)
				h.volumes[Project+"_drop-gateway"] = "files that wait"
				i := at(t, dir, "v1.1.0", h)
				ups := 0
				h.hook = func(line string) {
					if strings.HasPrefix(line, second+" up ") {
						if ups++; ups == 2 {
							h.hook = nil
							if err := i.CloseAccess(ctxOf(t)); err != nil {
								t.Error(err)
							}
							if h.refuse = refuse; refuse == "" {
								h.left = cut
							}
						}
					}
				}
				if s := update(t, i); refuse != "" && len(gatewaysOf(h)) > 0 {
					t.Fatalf("a later step failed, and gateways run: %+v", s)
				}
				i = reopened(t, h, dir, "v1.1.0")
				// A fault while it is opened leaves it closed, with its button.
				h.refuse = second + " up "
				if err := i.OpenAccess(ctxOf(t)); err != nil {
					t.Fatal(err)
				}
				if s := finish(t, i); s.Phase != "failed" || !s.Record.Closed || len(gatewaysOf(h)) > 0 {
					t.Fatalf("%+v, gateways %v", s, gatewaysOf(h))
				}
				h.refuse = ""
				if err := i.OpenAccess(ctxOf(t)); err != nil {
					t.Fatal(err)
				}
				if s := finish(t, i); s.Phase != "ready" || s.Record.Closed || len(gatewaysOf(h)) != 1 || h.wrong != "" {
					t.Fatalf("%+v, gateways %v; %s", s, gatewaysOf(h), h.wrong)
				}
				for _, b := range h.boxes {
					if b.service == "gateway" && (b.volumes["/var/lib/neronet"] != Project+"_identity-gateway" || h.volumes[b.volumes["/var/lib/neronet-drop"]] != "files that wait") {
						t.Fatalf("the gateway lost what is its own: %v", b.volumes)
					}
				}
			}
		}
	})
}

// A gateway that has stopped by itself carries nobody, and would start with the machine. Once it is written that access is
// closed it does not, wherever the power goes, and one that cannot be taken away does not keep the others.
func TestClosingReachesWhatHasStopped(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		for cut := range 8 {
			h, dir := livedIn(t, podman)
			for _, b := range h.boxes {
				b.running = b.running && b.service != "gateway"
			}
			i := at(t, dir, "v1.0.0", h)
			h.left = cut
			h.hook = func(line string) { // the word is written before anything is taken away
				if strings.HasPrefix(line, "rm --force") && !at(t, dir, "v1.0.0", h).Status().Record.Closed {
					t.Errorf("cut %d: something is taken away and it is not written", cut)
				}
			}
			err := i.CloseAccess(ctxOf(t))
			h.hook = nil
			h.again(true, false)
			if left := len(gatewaysOf(h)) > 0; left && (err == nil || !podman && slices.ContainsFunc(h.said, func(line string) bool { return strings.HasPrefix(line, "rm --force") })) {
				t.Fatalf("cut %d: %v, and a gateway starts with the machine", cut, err)
			}
			i = at(t, dir, "v1.0.0", h)
			if err := i.Settle(ctxOf(t)); err != nil {
				t.Fatal(err)
			}
			if s := finish(t, i); !s.Record.Closed || s.Closing || slices.ContainsFunc(h.boxes, func(b *box) bool { return b.service == "gateway" }) {
				t.Fatalf("cut %d: %+v", cut, s)
			}
		}
	})
}

// Closing begins with the policy of what carries the devices. When the word is never written, access is open, and stays so.
func TestAccessThatWasNeverClosedComesBackWithTheMachine(t *testing.T) {
	policies := func(h *house) (all []string) {
		for _, b := range h.boxes {
			if b.service == "gateway" && b.running {
				all = append(all, b.policy)
			}
		}
		return all
	}
	h, dir := livedIn(t, false)
	i := at(t, dir, "v1.0.0", h)
	before := policies(h)
	if len(before) != 1 || before[0] == "no" {
		t.Fatalf("the gateway has %v", before)
	}
	// The word cannot be written: its folder is gone.
	i.Dir = filepath.Join(dir, "gone")
	if err := i.CloseAccess(ctxOf(t)); err == nil || !slices.Equal(policies(h), before) {
		t.Fatalf("%v, and the gateway has %v, before %v", err, policies(h), before)
	}
	// The program ends in between.
	for _, b := range h.boxes {
		if b.service == "gateway" {
			b.policy = "no"
		}
	}
	i = at(t, dir, "v1.0.0", h)
	if err := i.Settle(ctxOf(t)); err != nil {
		t.Fatal(err)
	}
	h.again(true, false)
	if len(gatewaysOf(h)) != 1 {
		t.Fatal("no gateway starts with the machine")
	}
}

// The new version does not come up the first time (a slow or full machine), the update is to go back, and the power goes.
// The machine starts, this time the new version comes up, and people use it until the owner opens the guide.
func TestWhatWasSavedAfterAFailedFirstOpeningStays(t *testing.T) {
	t.Parallel()
	both(t, func(t *testing.T, podman bool) {
		for cut := 0; ; cut++ {
			h, dir := livedIn(t, podman)
			h.stays, h.left = "closed", cut
			update(t, at(t, dir, "v1.1.0", h))
			if !h.off {
				t.Logf("%d places to cut", cut)
				return
			}
			last := h.said[max(0, len(h.said)-2):]
			h.stays = ""
			h.again(true, false)
			if h.serves() != second {
				continue
			}
			h.volumes[second+"_postgres_data"] += " saved later"
			i := at(t, dir, "v1.1.0", h)
			_ = i.Settle(ctxOf(t))
			s := finish(t, i)
			if !strings.Contains(h.content(), "saved later") {
				t.Errorf("cut %d after %q: %q serves with %q, lost what was saved; went back %+v", cut, last, h.serves(), h.content(), s.Record.WentBack)
			}
		}
	})
}

// Somebody deletes a volume of the new version by hand. If people had used that version, the rest is not deleted.
func TestWhatIsLeftOfAUsedVersionStays(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		h, dir := livedIn(t, podman)
		h.hook = func(line string) {
			if strings.Contains(line, second+" --profile backup up") {
				h.left = 0
			}
		}
		update(t, at(t, dir, "v1.1.0", h))
		h.hook = nil
		h.again(true, false)
		if !h.used("saved later") {
			t.Fatal("nobody could use the new version")
		}
		delete(h.volumes, second+"_valkey_data")
		i := at(t, dir, "v1.1.0", h)
		_ = i.Settle(ctxOf(t))
		if s := finish(t, i); s.Phase != "failed" || s.Problem.Code != "update_unknown" || !strings.Contains(h.volumes[second+"_postgres_data"], "saved later") {
			t.Fatalf("%+v %+v; %v", s, s.Problem, h.volumes)
		}
	})
}

// Access is closed while an update starts what was off of the old server: the way in comes up after it was taken away.
func TestAccessThatIsClosedWhileTheOldServerWakesStaysClosed(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		h, dir := livedIn(t, podman)
		for _, b := range h.boxes {
			h.halt(b)
		}
		i := at(t, dir, "v1.1.0", h)
		closed, open := false, 0
		h.hook = func(line string) {
			if closed && gateways(h) > 0 {
				if open == 0 {
					t.Logf("a gateway runs at %q", line)
				}
				open++
			}
			if !closed && strings.HasPrefix(line, Project+" ") && strings.Contains(line, " up ") && strings.Contains(line, "gateway") {
				closed = true
				if err := i.CloseAccess(ctxOf(t)); err != nil {
					t.Error(err)
				}
			}
		}
		s := update(t, i)
		if !closed {
			t.Fatalf("never closed: %+v %+v", s, s.Problem)
		}
		t.Logf("%d commands with a gateway", open)
		if open > 4 {
			t.Errorf("closed, and a gateway ran during %d commands", open)
		}
		if gateways(h) > 0 {
			t.Error("a gateway runs in the end")
		}
	})
}

// Something else holds the port of the gateway of a server that is off: the update goes on, and the server works.
func TestAWayInThatCannotStartDoesNotRefuseAnUpdate(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		h, dir := livedIn(t, podman)
		for _, b := range h.boxes {
			h.halt(b)
		}
		h.refuse, h.reason = " gateway", "port is already allocated"
		h.hook = func(line string) {
			if strings.Contains(line, "pull") { // whatever held it is gone by then
				h.refuse = ""
			}
		}
		if s := update(t, at(t, dir, "v1.1.0", h)); s.Phase != "ready" || s.Record.Version != "v1.1.0" || gateways(h) != 1 {
			t.Fatalf("%+v %+v, %d gateways", s, s.Problem, gateways(h))
		}
	})
}
