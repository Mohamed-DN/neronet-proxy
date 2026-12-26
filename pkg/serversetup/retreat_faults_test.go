package serversetup

import (
	"context"
	"maps"
	"slices"
	"strings"
	"testing"
)

func settleNow(t *testing.T, i *Installer) Status {
	t.Helper()
	if err := i.Settle(ctxOf(t)); err != nil {
		t.Fatal(err)
	}
	return finish(t, i)
}

func gateways(h *house) (n int) {
	for _, b := range h.boxes {
		if b.service == "gateway" && b.running {
			n++
		}
	}
	return n
}

// Access is closed while the backup is made or the new version is downloaded: its gateway is made after that, and must not
// start, neither by itself after a cut nor when the new version opens.
func TestAccessThatIsClosedEarlyStaysClosed(t *testing.T) {
	t.Parallel()
	both(t, func(t *testing.T, podman bool) {
		for _, when := range []string{"neronet-backup once", "pull"} {
			for cut := 0; ; cut += 3 {
				h, dir := livedIn(t, podman)
				i := at(t, dir, "v1.1.0", h)
				closed := false
				h.hook = func(line string) {
					if closed && gateways(h) > 0 {
						t.Errorf("closed at %q: a gateway runs at %q", when, line)
					}
					if !closed && strings.Contains(line, when) {
						if err := i.CloseAccess(ctxOf(t)); err != nil {
							t.Error(err)
						}
						closed, h.left = true, cut
					}
				}
				s := update(t, i)
				h.hook = nil
				if !h.off {
					if s.Phase != "ready" || h.serves() != second || gateways(h) > 0 {
						t.Errorf("%+v %+v, %q", s, s.Problem, h.serves())
					}
					break
				}
				h.again(true, false)
				if gateways(h) > 0 {
					t.Fatalf("closed at %q, cut %d: a gateway starts with the machine\n%s", when, cut, tale(h.said))
				}
			}
		}
	})
}

// PostgreSQL does not start on a full disk, so the copy that has filled it goes before the old server starts.
func TestACopyThatFillsTheDiskGoesFirst(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		h, dir := livedIn(t, podman)
		h.hook = func(line string) {
			copies := strings.Contains(line, "diff -r")
			if copies {
				h.full, h.volumes[second+"_postgres_data"] = true, "half a copy"
			}
			h.refuse, h.reason = "", "No space left on device"
			if h.volumes[second+"_postgres_data"] == "" {
				h.full = false
			}
			for _, b := range h.boxes {
				if h.full && (copies || b.service == "postgres" && line == "start "+b.id) {
					h.refuse = line
				}
			}
		}
		if s := update(t, at(t, dir, "v1.1.0", h)); s.Phase != "failed" || s.Record.Next != nil || h.serves() != Project || h.content() != "new first" {
			t.Errorf("%+v %+v, %q serves", s, s.Problem, h.serves())
		}
	})
}

// The button changes nothing when the old server could not start.
func TestGoingBackIsRefusedWhileItCannotWork(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		for want, change := range map[string]func(*house){
			"no_room_back":  func(h *house) { h.full = true },
			"old_gone":      func(h *house) { delete(h.volumes, Project+"_postgres_data") },
			"old_not_ready": func(h *house) { h.refuse = "UPDATE mesh_epochs" },
		} {
			h, _, i := opened(t, podman)
			change(h)
			if err := i.GoBack(ctxOf(t)); err != nil {
				t.Fatal(err)
			}
			s := finish(t, i)
			if s.Phase != "failed" || s.Problem.Code != want || s.Record.Next == nil || s.Record.Next.Back {
				t.Errorf("%s: %+v %+v", want, s, s.Problem)
			}
			for _, b := range h.boxes {
				if b.project == Project && b.service == "postgres" && b.running {
					t.Errorf("%s: the old database still runs", want)
				}
			}
			// The new version still can come up.
			h.stays, h.refuse, h.full = "", "", false
			if s := settleNow(t, i); s.Phase != "ready" || h.serves() != second || h.wrong != "" {
				t.Errorf("%s: %+v %+v, %q serves; %s", want, s, s.Problem, h.serves(), h.wrong)
			}
		}
	})
}

// The old backend ran until the update, and does not come up any more. That must not be the end: a newer version repairs it.
func TestAnOldBackendThatStaysDownIsNoDeadEnd(t *testing.T) {
	for _, button := range []bool{false, true} {
		both(t, func(t *testing.T, podman bool) {
			h, dir := livedIn(t, podman)
			h.loses = !button
			if button {
				h.stays = "opened"
			}
			h.hook = func(line string) {
				h.broken = h.broken || strings.Contains(line, "diff -r")
				for _, b := range h.boxes {
					if h.broken && b.service == "backend" && b.version == "v1.0.0" {
						h.halt(b)
					}
				}
			}
			i := at(t, dir, "v1.1.0", h)
			s := update(t, i)
			if button {
				if err := i.GoBack(ctxOf(t)); err != nil {
					t.Fatal(err)
				}
				s = finish(t, i)
			}
			if s.Record.Next != nil || s.Note == nil {
				t.Fatalf("button %v: %+v %+v", button, s, s.Problem)
			}
			h.loses, h.stays = false, ""
			i = at(t, dir, "v1.2.0", h)
			if err := i.Update(ctxOf(t), true); err != nil {
				t.Fatal(err)
			}
			if s := finish(t, i); s.Phase != "ready" || h.serves() != second {
				t.Errorf("button %v: %+v %+v, %q serves", button, s, s.Problem, h.serves())
			}
		})
	}
}

// Compose is a program of its own: when the guide is killed it can still end what it was doing, and make containers that hold
// the copies after they were taken away.
func TestContainersThatAreMadeLateDoNotHoldTheCopies(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		h, dir := livedIn(t, podman)
		h.hook = func(line string) {
			if strings.HasPrefix(line, second+" up ") {
				h.left = 0
			}
		}
		update(t, at(t, dir, "v1.1.0", h))
		h.off, h.left = false, -1
		late := false
		h.hook = func(line string) {
			if !late && strings.HasPrefix(line, "volume ls") {
				late = true
				_, _ = h.orphan()
			}
		}
		s := settleNow(t, at(t, dir, "v1.1.0", h))
		h.hook = nil
		if !late || h.serves() != Project {
			t.Fatalf("%+v %+v, %q serves", s, s.Problem, h.serves())
		}
		if s := update(t, at(t, dir, "v1.1.0", h)); s.Phase != "ready" || h.serves() != second || h.content() != "new first" {
			t.Errorf("%+v %+v, %q", s, s.Problem, h.content())
		}
	})
}

func TestAnotherServerWithTheSecondNameIsLeftAlone(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		h, dir := livedIn(t, podman)
		h.volumes[second+"_postgres_data"] = "another server"
		h.boxes = append(h.boxes, &box{id: id(777777), service: "postgres", project: second, folder: t.TempDir(), policy: "unless-stopped", running: true,
			volumes: map[string]string{"/var/lib/postgresql": second + "_postgres_data"}})
		s := update(t, at(t, dir, "v1.1.0", h))
		if s.Phase != "failed" || s.Problem.Code != "name_in_use" || h.volumes[second+"_postgres_data"] != "another server" || h.serves() != Project ||
			!slices.ContainsFunc(h.boxes, func(b *box) bool { return b.id == id(777777) && b.running }) {
			t.Errorf("%+v %+v, %q serves", s, s.Problem, h.serves())
		}
	})
}

// Its containers can be gone while its data waits for it.
func TestTheDataOfAnotherServerWithTheSecondNameIsLeftAlone(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		h, dir := livedIn(t, podman)
		h.volumes[second+"_postgres_data"] = "another server"
		if s := update(t, at(t, dir, "v1.1.0", h)); s.Phase != "failed" || s.Problem.Code != "name_in_use" ||
			h.volumes[second+"_postgres_data"] != "another server" || h.serves() != Project {
			t.Errorf("%+v %+v, %q serves", s, s.Problem, h.serves())
		}
	})
}

// What this server left behind itself is not taken for another one, also after an update that went well, and also when a
// program that did not write down yet that both names are its own made that update.
func TestWhatAnUpdateLeftDoesNotRefuseTheNext(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		for _, earlier := range []bool{false, true} {
			h, dir := livedIn(t, podman)
			if s := update(t, at(t, dir, "v1.1.0", h)); s.Phase != "ready" {
				t.Fatalf("%+v %+v", s, s.Problem)
			}
			rec, err := loadRecord(dir)
			if err != nil || !rec.Both {
				t.Fatalf("%+v, %v", rec, err)
			}
			rec.Both = !earlier
			if err := rec.save(dir); err != nil {
				t.Fatal(err)
			}
			h.volumes[Project+"_postgres_data"] = "made late"
			if s := update(t, at(t, dir, "v1.2.0", h)); s.Phase != "ready" || h.serves() != Project || h.volumes[Project+"_postgres_data"] == "made late" {
				t.Errorf("earlier %v: %+v %+v, %q serves", earlier, s, s.Problem, h.serves())
			}
		}
	})
}

// The container that empties copies deletes by itself, so a cut at any moment around it must not leave one that reaches
// what the next update uses.
func TestWhatEmptiesTheCopiesIsGoneBeforeTheNextUpdate(t *testing.T) {
	t.Parallel()
	both(t, func(t *testing.T, podman bool) {
		for cut := 0; ; cut++ {
			h, dir := livedIn(t, podman)
			h.loses, h.refuse = true, "volume rm"
			seen := false
			h.hook = func(line string) {
				if !seen && strings.HasPrefix(line, "volume rm") {
					seen = true
					h.left = cut
				}
			}
			update(t, at(t, dir, "v1.1.0", h))
			ended := !h.off
			h.hook, h.refuse, h.loses = nil, "", false
			h.again(true, false)
			settleNow(t, at(t, dir, "v1.1.0", h))
			h.hook = func(line string) {
				for _, b := range h.boxes {
					if b.service != "forget" || !b.running {
						continue
					}
					for _, name := range b.volumes {
						if slices.ContainsFunc(h.boxes, func(o *box) bool {
							return o != b && o.running && slices.Contains(slices.Collect(maps.Values(o.volumes)), name)
						}) {
							t.Errorf("cut %d: %s is in use and will be emptied, at %q", cut, name, line)
						}
					}
				}
			}
			if s := update(t, at(t, dir, "v1.1.0", h)); s.Phase != "ready" || h.serves() != second || h.content() == "" {
				t.Fatalf("cut %d: %+v %+v, %q serves", cut, s, s.Problem, h.serves())
			}
			if !seen {
				t.Fatal("nothing was to be deleted")
			}
			if ended {
				return
			}
		}
	})
}

// Until the devices are let in, access counts as closed: a cut in between leaves it so.
func TestAccessThatWasBeingOpenedIsShutAfterACut(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		for cut := 0; ; cut++ {
			h, dir := livedIn(t, podman)
			i := at(t, dir, "v1.0.0", h)
			if err := i.CloseAccess(ctxOf(t)); err != nil {
				t.Fatal(err)
			}
			h.left = cut
			err := i.OpenAccess(ctxOf(t))
			if err == nil {
				finish(t, i)
			}
			if !h.off {
				if cut < 2 || gateways(h) != 1 {
					t.Errorf("%d cuts, %v, %d gateways", cut, err, gateways(h))
				}
				return
			}
			h.again(true, false)
			if s := settleNow(t, at(t, dir, "v1.0.0", h)); !s.Record.Closed || gateways(h) != 0 {
				t.Fatalf("cut %d: %+v, %d gateways", cut, s, gateways(h))
			}
		}
	})
}

// late does something between the button and the task that it begins.
type late struct {
	*house
	then func()
}

func (l *late) Check(context.Context) error {
	if then := l.then; then != nil {
		l.then = nil
		then()
	}
	return nil
}

func TestTheButtonOnAPageThatIsOld(t *testing.T) {
	h, _, i := opened(t, false)
	h.stays = ""
	i.Engine = &late{h, func() { settleNow(t, i) }}
	if err := i.GoBack(ctxOf(t)); err != nil {
		t.Fatal(err)
	}
	if s := finish(t, i); s.Phase != "ready" || h.serves() != second || !strings.Contains(h.content(), "later") {
		t.Errorf("%+v %+v, %q", s, s.Problem, h.content())
	}
}

// Compose can make the new version once more after it was taken away, and that holds the port of the old one.
func TestWhatIsMadeLateDoesNotKeepTheOldServerOff(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		h, dir := livedIn(t, podman)
		h.loses = true
		gone, late := false, false
		page := func(project string) *box {
			at := slices.IndexFunc(h.boxes, func(b *box) bool { return b.project == project && b.service == "frontend" })
			if at < 0 {
				return nil
			}
			return h.boxes[at]
		}
		h.hook = func(line string) {
			h.refuse, h.reason = "", "port is already allocated"
			gone = gone || strings.HasPrefix(line, "volume rm")
			if gone && !late {
				late = true
				h.boxes = append(h.boxes, &box{id: id(888888), service: "frontend", project: second, running: true, volumes: map[string]string{}})
			}
			if old := page(Project); late && page(second) != nil && line == "start "+old.id {
				h.refuse = line
			}
		}
		i := at(t, dir, "v1.1.0", h)
		if s := update(t, i); !late || s.Phase != "failed" || s.Problem.Code != "old_not_back" || page(second) != nil {
			t.Fatalf("%+v %+v", s, s.Problem)
		}
		if s := settleNow(t, i); s.Phase != "ready" || h.serves() != Project || !page(Project).running {
			t.Errorf("%+v %+v, %q serves", s, s.Problem, h.serves())
		}
	})
}

// If nobody opens the guide again, the copies that could not be deleted are emptied all the same.
func TestCopiesThatStayAreEmptiedLater(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		h, dir := livedIn(t, podman)
		h.loses, h.refuse = true, "volume rm"
		update(t, at(t, dir, "v1.1.0", h))
		empties := func() bool {
			return slices.ContainsFunc(h.boxes, func(b *box) bool { return b.service == "forget" && b.running })
		}
		if !empties() {
			t.Fatalf("nothing empties them\n%s", tale(h.said))
		}
		h.refuse = ""
		if s := settleNow(t, at(t, dir, "v1.1.0", h)); s.Phase != "ready" || s.Record.Copies != "" || empties() || h.volumes[second+"_postgres_data"] != "" {
			t.Errorf("%+v, still emptied %v", s, empties())
		}
	})
}

// The engine starts again alone just before it is told what starts by itself.
func TestAnEngineThatStartsAgainLeavesNothingOff(t *testing.T) {
	h, dir := livedIn(t, false)
	began, last := false, false
	h.hook = func(line string) {
		// The policies are set once more at the end, after the backup service has started.
		last = last || strings.Contains(line, " up ") && strings.HasSuffix(line, " backup")
		if strings.HasPrefix(line, "update --restart=always") && last && !began {
			began = true
			for _, b := range h.boxes {
				if b.project == second && b.service == "frontend" {
					h.halt(b)
				}
			}
		}
	}
	if s := update(t, at(t, dir, "v1.1.0", h)); s.Phase != "ready" || !began {
		t.Fatalf("%+v %+v", s, s.Problem)
	}
	for _, b := range h.boxes {
		if b.project == second && slices.Contains(core, b.service) && !b.running {
			t.Errorf("%s is off", b.service)
		}
	}
}
