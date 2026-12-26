package serversetup

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	proxy "github.com/sovereign/proxy/v4"
)

const second = Project + secondly

// house is a computer that runs a server of this program, with an engine that keeps to the rules that matter for an
// update: what starts with it, who can write to which database, and that the power can go around any command.
type house struct {
	podman  bool
	boxes   []*box
	volumes map[string]string // what is in them
	marks   map[string]string // the file "closed" in the backend's
	ids     map[string]string // the file "update" there
	unit    string
	started int
	starts  map[string]string // when each container last started
	open    map[string]bool   // backends that answer
	left    int
	off     bool
	refuse  string
	reason  string // what the engine says when it refuses
	engine  string // "" or how the engine starts again by itself after a command: "alone", "live" or "dies"
	at      int    // before which command
	said    []string
	wrong   string // the first thing that must never be
	pages   error
	loses   bool              // the new version loses something
	dies    bool              // the new backend ends after a while
	stays   string            // "closed": version 1.1.0 of the backend does not start when it is open; "opened": it ends after it was
	full    bool              // the disk
	hook    func(line string) // before each command
	moved   map[string]string // volumes that are a place somebody gave them
	away    int               // how many backups were made while the second place does not answer; -1 is that it does
	onStop  func()
	orphan  func() (string, error) // what was going on when the power, or the guide, went
	settled []string               // whose database was told that time has passed
	waits   int                    // how often the new version still says that its migrations are not through
	broken  bool                   // the backend of version 1.0.0 does not come up
}

func newHouse(podman bool) *house {
	h := &house{podman: podman, volumes: map[string]string{}, marks: map[string]string{}, ids: map[string]string{}, starts: map[string]string{}, open: map[string]bool{}, left: -1, at: -1, away: -1}
	h.volumes["somebody_elses"] = "not ours"
	return h
}

func (h *house) never(format string, args ...any) {
	if h.wrong == "" {
		h.wrong = fmt.Sprintf(format, args...) + " after " + h.said[len(h.said)-1]
	}
}

func (h *house) launch(b *box) {
	if b.running {
		return
	}
	b.running, b.stopped = true, false
	h.started++
	h.starts[b.id] = fmt.Sprint(h.started)
	if b.service == "backend" {
		data := b.volumes["/app/data"]
		h.open[b.id] = h.marks[data] != "closed"
		if h.broken && b.version == "v1.0.0" {
			h.open[b.id] = false
		}
		if h.open[b.id] && b.version == "v1.1.0" && h.stays != "" {
			h.open[b.id] = false
			if h.stays == "closed" {
				return
			}
		}
		if h.marks[data] == "checked" {
			delete(h.marks, data)
		}
	}
}

func (h *house) halt(b *box) { b.running, h.open[b.id] = false, false }

// look finds what must never be, whatever happens.
func (h *house) look() {
	open, gateways := 0, 0
	for _, b := range h.boxes {
		if !b.running {
			continue
		}
		if b.service == "gateway" {
			gateways++
		}
		if h.open[b.id] {
			open++
			for _, name := range []string{"postgres", "valkey"} {
				if !slices.ContainsFunc(h.boxes, func(o *box) bool { return o.project == b.project && o.service == name && o.running }) {
					h.never("%s answers without %s", b.project, name)
				}
			}
		}
	}
	if open > 1 {
		h.never("two servers answer")
	}
	if gateways > 1 {
		h.never("two gateways with one identity run")
	}
	if h.volumes["somebody_elses"] == "" || h.volumes[Project+"_identity-gateway"] == "" || h.volumes[Project+"_backup_repo"] == "" {
		h.never("something is gone that nobody may delete")
	}
}

// used is a person who saves something wherever a server answers.
func (h *house) used(what string) bool {
	for _, b := range h.boxes {
		if b.running && h.open[b.id] {
			for _, o := range h.boxes {
				if o.project == b.project && o.service == "postgres" && o.running {
					h.volumes[o.volumes["/var/lib/postgresql"]] += " " + what
					return true
				}
			}
		}
	}
	return false
}

func (h *house) serves() string {
	for _, b := range h.boxes {
		if b.running && h.open[b.id] {
			return b.project
		}
	}
	return ""
}

func (h *house) content() string { return h.volumes[h.serves()+"_postgres_data"] }

// again is the machine that starts, or the engine alone; live leaves running what runs.
func (h *house) again(machine, live bool) {
	h.off, h.left = false, -1
	if h.podman && !machine {
		return // there is no engine that could start again
	}
	was := map[*box]bool{}
	for _, b := range h.boxes {
		was[b] = b.running
		if !live {
			h.halt(b)
		}
	}
	for _, service := range append(slices.Clone(inOrder), "forget") {
		for _, b := range h.boxes {
			if b.service != service {
				continue
			}
			if h.podman && (b.project == h.unit || service == "forget") || !h.podman && (b.policy == "always" || b.policy == "unless-stopped" && was[b] && !b.stopped) {
				h.launch(b)
			}
		}
	}
	h.look()
}

func (h *house) does(line string, what func() (string, error)) (string, error) {
	if h.off {
		return "", errPower
	}
	h.said = append(h.said, line)
	if h.hook != nil {
		h.hook(line)
	}
	if h.at == len(h.said) && h.engine != "" {
		if h.engine == "dies" { // Docker stops what went on without it, and calls that stopped by hand
			for _, b := range h.boxes {
				b.stopped = b.stopped || b.running
			}
		}
		h.again(false, h.engine == "live")
		h.used("while the engine started again")
	}
	if h.left == 0 {
		h.off, h.orphan = true, what
		return "", errPower
	}
	if h.refuse != "" && strings.Contains(line, h.refuse) {
		return h.reason, errors.New("exit status 1")
	}
	out, err := what()
	if err != nil {
		return out, err
	}
	h.look()
	if h.left == 1 {
		h.off = true
		return "", errPower
	}
	h.left = max(h.left-2, -1)
	return out, nil
}

func (h *house) Check(context.Context) error {
	if h.off {
		return &Problem{Code: "engine_stopped"}
	}
	return nil
}
func (h *house) Project() string                               { return Project }
func (h *house) Named(project string) Engine                   { return houseAs{h, project} }
func (h *house) Podman(context.Context) (bool, error)          { return h.podman, nil }
func (h *house) Holds(context.Context) (bool, []string, error) { return len(h.boxes) > 0, nil, nil }
func (h *house) find(id string) *box {
	at := slices.IndexFunc(h.boxes, func(b *box) bool { return b.id == id })
	if at < 0 {
		return nil
	}
	return h.boxes[at]
}

func (h *house) Compose(context.Context, string, []string, Pipes, ...string) (string, error) {
	return "", errors.New("for which project?")
}

func (h *house) Run(_ context.Context, pipes Pipes, args ...string) (string, error) {
	line := strings.Join(args, " ")
	out, err := h.does(line, func() (string, error) { return h.run(line, args) })
	if pipes.Out != nil && err == nil {
		_, err = io.WriteString(pipes.Out, out)
		return "", err
	}
	return out, err
}

func (h *house) run(line string, args []string) (string, error) {
	each := func(ids []string, do func(*box)) error {
		for _, id := range ids {
			b := h.find(id)
			if b == nil {
				return errors.New("no such container " + id)
			}
			do(b)
		}
		return nil
	}
	switch args[0] {
	case "ps":
		label := strings.TrimPrefix(args[len(args)-1], "label=")
		var ids []string
		for _, b := range h.boxes {
			if label == projectLabel+"="+b.project || (b.service == "forget" && label == forgetting+"="+Project) {
				ids = append(ids, b.id)
			}
		}
		return strings.Join(ids, "\n"), nil
	case "inspect":
		all := []map[string]any{}
		err := each(args[3:], func(b *box) {
			if h.dies && b.project == second && b.service == "backend" && slices.ContainsFunc(h.said, func(s string) bool { return strings.HasSuffix(s, "check-update.js all") }) {
				h.halt(b)
			}
			c := b.inspected()
			health := "healthy"
			if (h.stays != "" && b.version == "v1.1.0" || h.broken && b.version == "v1.0.0") && b.service == "backend" && b.running && !h.open[b.id] && h.marks[b.volumes["/app/data"]] != "closed" {
				h.started++ // it ends, and the engine starts it again
				h.starts[b.id], health = fmt.Sprint(h.started), "starting"
			}
			c["State"] = map[string]any{"Running": b.running, "StartedAt": h.starts[b.id], "Health": map[string]string{"Status": health}}
			all = append(all, c)
		})
		b, _ := json.Marshal(all)
		return string(b), err
	case "update":
		if h.podman {
			return "", errors.New("this Podman cannot do that")
		}
		return "", each(args[2:], func(b *box) { b.policy = strings.TrimPrefix(args[1], "--restart=") })
	case "stop":
		if h.onStop != nil {
			h.onStop()
		}
		return "", each(args[3:], func(b *box) { h.halt(b); b.stopped = true })
	case "start":
		return "", each(args[1:], h.launch)
	case "restart":
		return "", each(args[3:], func(b *box) { h.halt(b); h.launch(b) })
	case "rm":
		return "", each(slices.DeleteFunc(args[2:], func(a string) bool { return a == "--volumes" }), func(b *box) {
			h.halt(b)
			h.boxes = slices.DeleteFunc(h.boxes, func(o *box) bool { return o == b })
		})
	case "volume":
		if args[1] == "inspect" {
			return volumesInspected(args[2:], h.moved)
		}
		if args[1] == "ls" {
			return strings.Join(slices.Collect(maps.Keys(h.volumes)), "\n"), nil
		}
		for _, name := range args[2:] {
			if _, ok := h.volumes[name]; !ok {
				return "", errors.New("no such volume " + name)
			}
			for _, b := range h.boxes {
				if slices.Contains(slices.Collect(maps.Values(b.volumes)), name) {
					return "", fmt.Errorf("%s is in use by %s", name, b.service)
				}
			}
			delete(h.volumes, name)
			delete(h.marks, name)
			delete(h.ids, name)
		}
		return "", nil
	case "network":
		return "", nil
	case "exec":
		b := h.find(args[1])
		if !b.running {
			return "", errors.New("the container does not run")
		}
		switch {
		case strings.Contains(line, "UPDATE mesh_epochs"):
			h.settled = append(h.settled, b.project)
			return "", nil
		case strings.HasSuffix(line, "migrated"):
			if h.waits > 0 {
				h.waits--
				return "NERONET-WAIT\n", nil
			}
			return `NERONET-CHECK {"migrations":3}`, nil
		case strings.Contains(line, "check-update.js all"):
			return `NERONET-CHECK {"migrations":3}`, nil
		case strings.Contains(line, "_migrations"):
			return "001_a.sql", nil
		}
		content := h.volumes[b.volumes["/var/lib/postgresql"]]
		if h.loses && b.project == second {
			content = "less"
		}
		return content, nil
	}
	if args[0] != "run" {
		return "", fmt.Errorf("what is %q?", line)
	}
	vols := map[string]string{}
	for _, m := range regexp.MustCompile(`--volume ([^\s:]+):(\S+)`).FindAllStringSubmatch(line, -1) {
		if _, ok := h.volumes[m[1]]; !ok {
			return "", errors.New("no such volume " + m[1])
		}
		vols[m[2]] = m[1]
	}
	switch {
	case strings.Contains(line, "db/migrations"):
		return "001_a.sql 002_b.sql", nil
	case strings.Contains(line, "df -Pk /old "):
		if h.full {
			return "1000\n", nil
		}
		return "9000000\n", nil
	case strings.Contains(line, "du -sk"):
		return "2048\n9000000\n", nil
	case strings.Contains(line, "diff -r"):
		for _, b := range h.boxes {
			if names := slices.Collect(maps.Values(b.volumes)); b.running && (slices.Contains(names, vols["/old:ro"]) || slices.Contains(names, vols["/new"])) {
				return "", fmt.Errorf("%s is copied while %s runs", vols["/old:ro"], b.service)
			}
		}
		h.volumes[vols["/new"]] = h.volumes[vols["/old:ro"]]
		h.marks[vols["/new"]] = h.marks[vols["/old:ro"]]
		h.ids[vols["/new"]] = h.ids[vols["/old:ro"]]
	case strings.Contains(line, "echo unknown"):
		switch at := vols["/data:ro"]; {
		case !strings.Contains(line, `!= "`+h.ids[at]+`"`):
			return "unknown\n", nil
		case h.marks[at] != "":
			return "closed\n", nil
		}
		return "opened\n", nil
	case strings.Contains(line, "shut again"):
		h.marks[vols["/data"]] = "closed"
	case strings.Contains(line, "echo closed"):
		h.ids[vols["/data"]] = regexp.MustCompile(`echo (\w+) > /data/update`).FindStringSubmatch(line)[1]
		h.marks[vols["/data"]] = "closed"
	case strings.Contains(line, "echo checked"):
		if h.marks[vols["/data"]] != "" {
			h.marks[vols["/data"]] = "checked"
		}
	case strings.Contains(line, "--detach"):
		h.boxes = append(h.boxes, &box{id: id(9000000 + len(h.said)), service: "forget", policy: "always", running: true, volumes: vols})
	default:
		return "", fmt.Errorf("what is %q?", line)
	}
	return "", nil
}

// houseAs is the engine for the Compose commands of one project.
type houseAs struct {
	*house
	project string
}

var volumesOf = map[string]map[string]string{
	"postgres": {"/var/lib/postgresql": "postgres_data"}, "valkey": {"/data": "valkey_data"}, "backend": {"/app/data": "backend_data"},
	"gateway": {"/var/lib/neronet": "identity-gateway", "/var/lib/neronet-drop": "drop-gateway"}, "backup": {"/repo": "backup_repo", "/source": "backend_data"},
}

func (h houseAs) Compose(_ context.Context, dir string, files []string, pipes Pipes, args ...string) (string, error) {
	line := h.project + " " + strings.Join(args, " ")
	return h.does(line, func() (string, error) {
		for _, name := range append(slices.Clone(files), envFile) {
			if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
				return "", err
			}
		}
		over, _ := os.ReadFile(filepath.Join(dir, overlay))
		names := map[string]string{}
		for _, vols := range volumesOf {
			for _, key := range vols {
				names[key] = h.project + "_" + key
				if m := regexp.MustCompile(`(?m)^  ` + key + `:\n    external: true\n    name: "(.*)"$`).FindSubmatch(over); m != nil {
					names[key] = string(m[1])
				}
			}
		}
		policy := restartOf(dir)
		if slices.Contains(files, trial) {
			policy = "no"
		}
		mine := func(b *box) bool { return b.project == h.project }
		for len(args) > 1 && args[0] == "--profile" {
			args = args[2:]
		}
		named := slices.DeleteFunc(slices.Clone(args[1:]), func(a string) bool { return !slices.Contains(inOrder, a) })
		version := ""
		if m := regexp.MustCompile(`image: "b:(\S+)"`).FindSubmatch(over); m != nil {
			version = string(m[1])
		}
		for _, b := range slices.Clone(h.boxes) { // another image: the container is made anew
			if args[0] == "up" && mine(b) && b.service == "backend" && b.version != version {
				h.halt(b)
				h.boxes = slices.DeleteFunc(h.boxes, func(o *box) bool { return o == b })
			}
		}
		create := func() {
			for _, service := range []string{"postgres", "valkey", "backend", "frontend", "gateway", "backup"} {
				if len(named) > 0 && !slices.Contains(named, service) || slices.ContainsFunc(h.boxes, func(b *box) bool { return mine(b) && b.service == service }) {
					continue
				}
				b := &box{id: id(1000*len(h.said) + slices.Index(inOrder, service)), service: service, project: h.project, policy: policy, version: version, volumes: map[string]string{}}
				if service == "frontend" {
					b.ports = map[string][]binding{"8443/tcp": {{"192.168.1.10", "8443"}}}
				}
				for at, key := range volumesOf[service] {
					b.volumes[at] = names[key]
					if _, ok := h.volumes[names[key]]; !ok {
						h.volumes[names[key]] = "new"
					}
				}
				h.boxes = append(h.boxes, b)
			}
		}
		switch args[0] {
		case "config":
			all := map[string]map[string]string{}
			for key, name := range names {
				all[key] = map[string]string{"name": name}
			}
			return "", json.NewEncoder(pipes.Out).Encode(map[string]any{"volumes": all})
		case "create":
			create()
		case "up":
			create()
			for _, service := range inOrder {
				for _, b := range h.boxes {
					if !mine(b) || b.service != service || (len(named) > 0 && !slices.Contains(named, service)) || (len(named) == 0 && service == "backup") {
						continue
					}
					if len(b.ports) > 0 && slices.ContainsFunc(h.boxes, func(o *box) bool { return !mine(o) && o.running && len(o.ports) > 0 }) {
						return "", errors.New("the port is taken")
					}
					if service == "backup" && !slices.Contains(args, "--no-deps") && !slices.ContainsFunc(h.boxes, func(o *box) bool { return mine(o) && h.open[o.id] }) {
						return "", errors.New("the backup waits for the backend")
					}
					h.launch(b)
				}
			}
		case "rm":
			for _, b := range slices.Clone(h.boxes) {
				if mine(b) && (len(named) == 0 || slices.Contains(named, b.service)) && (!b.running || slices.Contains(args, "--stop")) {
					h.halt(b)
					h.boxes = slices.DeleteFunc(h.boxes, func(o *box) bool { return o == b })
				}
			}
		case "ps":
			var ids []string
			for _, b := range h.boxes {
				if mine(b) {
					ids = append(ids, b.id)
				}
			}
			return strings.Join(ids, "\n"), nil
		case "logs":
			return "Node ID: pk_0123", nil
		case "down":
			if slices.Contains(args, "--volumes") {
				return "", errors.New("volumes go by name")
			}
			for _, b := range h.boxes {
				if mine(b) {
					h.halt(b)
				}
			}
			h.boxes = slices.DeleteFunc(h.boxes, mine)
		case "exec":
			switch {
			case h.away < 0:
			case args[len(args)-1] == "once":
				h.away++
				return "the second place does not answer", errors.New("exit status 1")
			case args[len(args)-1] == "status":
				return fmt.Sprintf("last good backup: set 20261225T0%d0000Z, 0 min ago\nsecondary copy:   FAILED\n", h.away), nil
			}
		case "pull":
		default:
			return "", fmt.Errorf("what is %q?", line)
		}
		return "", nil
	})
}

type houseBoot struct{ *house }

func (h houseBoot) Here(context.Context) bool            { return true }
func (h houseBoot) Restarts(context.Context) bool        { return false }
func (h houseBoot) Project(string) (string, error)       { return h.unit, nil }
func (h houseBoot) Remove(context.Context, string) error { return errors.New("the server needs it") }
func (h houseBoot) Set(_ context.Context, _, project string) error {
	_, err := h.does("unit "+project, func() (string, error) { h.unit = project; return "", nil })
	return err
}
func (h houseBoot) Others(context.Context, string, string) ([]string, error) { return nil, nil }
func (h houseBoot) Switch(context.Context, bool, ...string) error            { return nil }

func at(t *testing.T, dir, version string, h *house) *Installer {
	t.Helper()
	i, err := Open(dir, version, Images{Backend: "b:" + version, Frontend: "f", Node: "n", Backup: "k", ACME: "a"}, h)
	if err != nil {
		t.Fatal(err)
	}
	i.wait, i.boot = 10*time.Microsecond, houseBoot{h}
	i.visit = func(context.Context, container, Settings) error { return h.pages }
	return i
}

// lived in is a house with a server of version 1.0.0 that somebody uses.
func livedIn(t *testing.T, podman bool) (*house, string) {
	t.Helper()
	h, dir := newHouse(podman), t.TempDir()
	home := Settings{Reach: Home, Address: "192.168.1.10"}
	i := at(t, dir, "v1.0.0", h)
	if err := writeFiles(dir, home, i.Images, (&Installer{podman: podman}).restarts(nil)); err != nil {
		t.Fatal(err)
	}
	if _, err := h.Named(Project).Compose(ctxOf(t), dir, composeFiles(home), Pipes{}, "up"); err != nil {
		t.Fatal(err)
	}
	if _, err := h.Named(Project).Compose(ctxOf(t), dir, composeFiles(home), Pipes{}, "--profile", "backup", "up", "backup"); err != nil {
		t.Fatal(err)
	}
	if err := (Record{Settings: home, Version: "v1.0.0", Ready: true}).save(dir); err != nil {
		t.Fatal(err)
	}
	h.unit, h.said = Project, []string{"nothing"}
	h.used("first")
	return h, dir
}

func update(t *testing.T, i *Installer) Status {
	t.Helper()
	if err := i.Update(ctxOf(t), false); err != nil {
		return Status{Problem: &Problem{Code: code(err)}}
	}
	return finish(t, i)
}

func TestAnUpdateRunsOnACopyAndTheNextOneGoesBackToTheFirstName(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		h, dir := livedIn(t, podman)
		for n, version := range []string{"v1.1.0", "v1.2.0", "v1.3.0"} {
			project := []string{second, Project, second}[n]
			i := at(t, dir, version, h)
			s := update(t, i)
			if s.Phase != "ready" || s.Record.Version != version || s.Update || s.Record.Next != nil || s.Record.Leaving != nil || s.Note != nil {
				t.Fatalf("%s: %+v %+v %+v", version, s, s.Problem, s.Record)
			}
			if h.serves() != project || h.content() != "new first"+strings.Repeat(" more", n) || h.wrong != "" {
				t.Fatalf("%s: %s serves with %q; %s", version, h.serves(), h.content(), h.wrong)
			}
			if !h.used("more") {
				t.Fatal("nobody can use it")
			}
			var left []string
			for name := range h.volumes {
				if strings.HasSuffix(name, "_data") {
					left = append(left, name)
				}
			}
			if len(left) != 3 || !strings.HasPrefix(left[0], project+"_") {
				t.Errorf("%s: volumes %q", version, left)
			}
			for _, b := range h.boxes {
				if b.project != project || !b.running || (!podman && b.policy != "always") {
					t.Errorf("%s: left over or off: %+v", version, b)
				}
			}
			h.again(true, false)
			if h.serves() != project {
				t.Errorf("%s: after a power cut %q serves", version, h.serves())
			}
			for _, name := range []string{trial, beforeDir} {
				if _, err := os.Stat(filepath.Join(dir, name)); err == nil {
					t.Errorf("%s: %s is still there", version, name)
				}
			}
		}
	})
}

// The power goes, or the engine starts again alone, around every single command, forward and on the way back. What
// somebody saved is always in the server that is there in the end.
func TestACutAtEveryStepOfAnUpdate(t *testing.T) {
	type way struct{ engine, refuse, stays string }
	for _, w := range []way{{}, {engine: "alone"}, {engine: "live"}, {engine: "dies"}, {refuse: "check-update.js all"}, {refuse: "echo checked"}, {stays: "closed"}, {engine: "alone", stays: "closed"}, {engine: "live", stays: "closed"}} {
		t.Run(w.engine+w.refuse+w.stays, func(t *testing.T) {
			t.Parallel()
			both(t, func(t *testing.T, podman bool) {
				if podman && w.engine != "" {
					return
				}
				neither, back := 0, 0
				for cut := 0; ; cut++ {
					if cut > 600 {
						t.Fatal("the update does not end")
					}
					h, dir := livedIn(t, podman)
					i := at(t, dir, "v1.1.0", h)
					h.refuse, h.stays = w.refuse, w.stays
					saved := []string{"first"}
					if w.engine == "" {
						h.left = cut
					} else {
						h.engine, h.at = w.engine, cut+2
					}
					s := update(t, i)
					last := h.said[len(h.said)-1]
					fail := func(format string, args ...any) {
						t.Helper()
						t.Fatalf("cut %d at %.40q: %s\n%s", cut, last, fmt.Sprintf(format, args...), tale(h.said))
					}
					if w.engine != "" && len(h.said) < h.at || w.engine == "" && !h.off {
						t.Logf("%d places to cut, in %d nothing started by itself, %d went back", cut, neither, back)
						if neither > 14 && w.stays == "" { // a version that does not start is there until the guide looks
							t.Error("too many moments without a server")
						}
						return
					}
					if w.engine != "" {
						last = h.said[h.at-1]
						if strings.Contains(h.volumes[Project+"_postgres_data"]+h.volumes[second+"_postgres_data"], "while") {
							saved = append(saved, "while the engine started again")
						}
					} else {
						h.again(true, false)
						h.refuse = ""
						if h.serves() == "" {
							neither++
						} else if h.used("then") {
							saved = append(saved, "then")
						}
						i = at(t, dir, "v1.1.0", h)
						if err := i.Settle(ctxOf(t)); err != nil {
							fail("%v", err)
						}
						s = finish(t, i)
						if s.Phase == "failed" {
							fail("%+v %+v", s, s.Problem)
						}
					}
					if h.wrong != "" {
						fail("%s", h.wrong)
					}
					for _, what := range saved {
						if !strings.Contains(h.content(), what) {
							fail("%q is lost: %s has %q; %+v", what, h.serves(), h.content(), s.Problem)
						}
					}
					if s.Record.Next != nil || (s.Record.Version == "v1.1.0") != (h.serves() == second) {
						fail("the record says %+v", s.Record)
					}
					if h.serves() == Project && s.Record.WentBack != nil {
						back++
						for _, b := range h.boxes {
							if b.project != Project || !b.running || b.policy != restartOf(dir) {
								fail("not as it was: %+v", b)
							}
						}
						over, _ := os.ReadFile(filepath.Join(dir, overlay))
						if !strings.Contains(string(over), "b:v1.0.0") {
							fail("the files are not those of the old version")
						}
					}
					// And then it works.
					h.engine, h.refuse, h.stays = "", "", ""
					if s.Record.Version != "v1.1.0" {
						if s = update(t, i); s.Phase != "ready" {
							fail("the next try: %+v %+v", s, s.Problem)
						}
					}
					h.again(true, false)
					if h.serves() != second || h.wrong != "" {
						fail("at the end %q serves; %s", h.serves(), h.wrong)
					}
				}
			})
		})
	}
}

func TestAnUpdateThatFailsGoesBackAndSaysWhy(t *testing.T) {
	for want, change := range map[string]func(*house){
		"failed_copy":      func(h *house) { h.refuse = "neronet-backup once" },
		"failed_download":  func(h *house) { h.refuse = "pull" },
		"failed_carry":     func(h *house) { h.refuse = "diff -r" },
		"failed_start":     func(h *house) { h.refuse = "backend frontend" },
		"update_lost":      func(h *house) { h.loses = true },
		"update_check":     func(h *house) { h.refuse = "check-update.js all" },
		"update_check ":    func(h *house) { h.refuse = "check-update.js" },
		"update_pages":     func(h *house) { h.pages = errors.New("refused") },
		"update_ended":     func(h *house) { h.dies = true },
		"update_ended ":    func(h *house) { h.stays = "closed" },
		"update_own_place": func(h *house) { h.moved = map[string]string{Project + "_postgres_data": "/srv/pg"} },
		"update_own_place ": func(h *house) {
			for _, b := range h.boxes {
				if b.service == "backend" {
					b.binds = map[string]string{"/app/data/keys": "/srv/keys"}
				}
			}
		},
	} {
		want = strings.TrimSpace(want)
		both(t, func(t *testing.T, podman bool) {
			h, dir := livedIn(t, podman)
			change(h)
			s := update(t, at(t, dir, "v1.1.0", h))
			if s.Phase != "failed" || s.Problem.Code != want || s.Record.Version != "v1.0.0" || !s.Update || h.serves() != Project || h.wrong != "" {
				t.Fatalf("%s: %+v %+v, %q serves; %s", want, s, s.Problem, h.serves(), h.wrong)
			}
			if w := s.Record.WentBack; want != "failed_copy" && (w == nil || w.Code != want || w.Version != "v1.1.0") {
				t.Errorf("%s: remembered %+v", want, w)
			}
			if slices.ContainsFunc(slices.Collect(maps.Keys(h.volumes)), func(name string) bool { return strings.HasPrefix(name, second) }) {
				t.Errorf("%s: a copy is left", want)
			}
			if over, _ := os.ReadFile(filepath.Join(dir, overlay)); !strings.Contains(string(over), "b:v1.0.0") {
				t.Errorf("%s: the files are not those of the old version", want)
			}
		})
	}
}

// Once the new version has begun to act there is no way back, whatever happens to it: somebody may have used it.
func TestAVersionThatHasOpenedIsNotGivenUp(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		h, dir := livedIn(t, podman)
		h.stays = "opened"
		i := at(t, dir, "v1.1.0", h)
		s := update(t, i)
		for range 2 {
			if s.Phase != "failed" || s.Problem.Code != "update_open" || s.Record.Next == nil || !s.Record.Next.Passed || h.wrong != "" {
				t.Fatalf("%+v %+v %+v; %s", s, s.Problem, s.Record, h.wrong)
			}
			h.again(true, false)
			i = at(t, dir, "v1.1.0", h)
			_ = i.Settle(ctxOf(t))
			s = finish(t, i)
		}
		h.stays = ""
		if err := i.Settle(ctxOf(t)); err != nil {
			t.Fatal(err)
		}
		if s := finish(t, i); s.Phase != "ready" || h.serves() != second || h.content() != "new first" && h.content() != "first" {
			t.Errorf("%+v %+v, %q", s, s.Problem, h.content())
		}
	})
}

// The place for the second copy is a disk that is unplugged or a NAS that is off. The backup here is good, so the server
// is brought up to date all the same, and the owner is told.
func TestAnUpdateDoesNotWaitForTheSecondPlace(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		h, dir := livedIn(t, podman)
		h.away = 1
		s := update(t, at(t, dir, "v1.1.0", h))
		if s.Phase != "ready" || s.Record.Version != "v1.1.0" || s.Record.Leaving != nil || s.Note == nil || s.Note.Code != "second_copy_failed" {
			t.Errorf("status %+v, note %+v", s, s.Note)
		}
	})
}

// What the owner had turned on is on in the new version too.
func TestAnUpdateKeepsWhatIsOn(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		h, dir := livedIn(t, podman)
		rec, err := loadRecord(dir)
		if err != nil {
			t.Fatal(err)
		}
		rec.Door = true
		if err := writeFiles(dir, rec.Settings, Images{Backend: "b:v1.0.0", Frontend: "f", Node: "n", Backup: "k", ACME: "a"}, (&Installer{podman: podman}).restarts(nil)); err != nil {
			t.Fatal(err)
		}
		if err := rec.save(dir); err != nil {
			t.Fatal(err)
		}
		s := update(t, at(t, dir, "v1.1.0", h))
		text, _ := os.ReadFile(filepath.Join(dir, overlay))
		if s.Phase != "ready" || !s.Record.Door || !strings.Contains(string(text), "\n  door:\n    image: \"n\"\n") || !strings.Contains(string(text), "b:v1.1.0") {
			t.Errorf("%+v %+v\n%s", s, s.Problem, text)
		}
	})
}

// Until the first backup of the new version, the old data stays, and does not stay for good.
func TestTheOldDataWaitsForABackup(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		h, dir := livedIn(t, podman)
		i := at(t, dir, "v1.1.0", h)
		h.refuse = second + " exec --no-TTY backup neronet-backup once"
		s := update(t, i)
		if s.Phase != "ready" || s.Note == nil || s.Note.Code != "old_copy_kept" || s.Record.Leaving == nil || h.volumes[Project+"_postgres_data"] == "" {
			t.Fatalf("%+v %+v", s, s.Note)
		}
		waits := func() *box {
			at := slices.IndexFunc(h.boxes, func(b *box) bool { return b.service == "forget" })
			if at < 0 {
				return nil
			}
			return h.boxes[at]
		}
		if b := waits(); b == nil || len(b.volumes) != 3 {
			t.Fatalf("nothing empties them after a week: %+v", b)
		}
		if slices.ContainsFunc(h.boxes, func(b *box) bool { return b.project == Project }) {
			t.Error("the old containers are still there")
		}
		h.again(true, false)
		if !waits().running {
			t.Error("after a power cut nothing empties them")
		}
		h.refuse = ""
		i = at(t, dir, "v1.1.0", h)
		if err := i.Settle(ctxOf(t)); err != nil {
			t.Fatal(err)
		}
		if s := finish(t, i); s.Phase != "ready" || s.Record.Leaving != nil || h.volumes[Project+"_postgres_data"] != "" || waits() != nil || h.wrong != "" {
			t.Errorf("%+v, %s", s, h.wrong)
		}
	})
}

// A phone that was stolen a minute ago must not keep its way because the server is being updated.
func TestAccessIsClosedInTheMiddleOfAnUpdate(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		for _, refuse := range []string{"", "check-update.js all"} {
			h, dir := livedIn(t, podman)
			i := at(t, dir, "v1.1.0", h)
			gateways := func() bool {
				return slices.ContainsFunc(h.boxes, func(b *box) bool { return b.service == "gateway" && b.running })
			}
			h.refuse = refuse
			h.onStop = func() {
				h.onStop = nil
				if err := i.CloseAccess(ctxOf(t)); err != nil {
					t.Error(err)
				}
			}
			if s := update(t, i); !s.Record.Closed || gateways() || h.serves() == "" || h.wrong != "" {
				t.Fatalf("%q: %+v, a gateway runs: %v; %s", refuse, s, gateways(), h.wrong)
			}
			h.again(true, false)
			if gateways() {
				t.Errorf("%q: a power cut opened it again", refuse)
			}
			if got := code(i.Update(ctxOf(t), false)); got != "access_closed" && refuse != "" {
				t.Errorf("another task would open it: %q", got)
			}
			h.refuse = ""
			if err := i.OpenAccess(ctxOf(t)); err != nil {
				t.Fatal(err)
			}
			if s := finish(t, i); s.Phase != "ready" || s.Record.Closed || !gateways() {
				t.Errorf("%q: %+v", refuse, s)
			}
			if err := i.CloseAccess(ctxOf(t)); err != nil || gateways() {
				t.Errorf("%q: %v", refuse, err)
			}
			if h.again(true, false); gateways() || h.serves() == "" {
				t.Errorf("%q: a power cut opened it again, or %q serves", refuse, h.serves())
			}
		}
	})
}

// The same when the power goes at any moment after that.
func TestAccessStaysClosedThroughACut(t *testing.T) {
	t.Parallel()
	both(t, func(t *testing.T, podman bool) {
		for cut := 0; ; cut++ {
			h, dir := livedIn(t, podman)
			i := at(t, dir, "v1.1.0", h)
			gateways := func() bool {
				return slices.ContainsFunc(h.boxes, func(b *box) bool { return b.service == "gateway" && b.running })
			}
			h.onStop = func() {
				h.onStop = nil
				if err := i.CloseAccess(ctxOf(t)); err != nil {
					t.Error(err)
				}
				h.left = 2*cut + 2
			}
			s := update(t, i)
			if !h.off {
				if cut < 20 || s.Phase != "ready" {
					t.Errorf("%d cuts, %+v", cut, s)
				}
				return
			}
			for range 2 {
				if h.again(true, false); gateways() {
					t.Fatalf("cut %d opened it again\n%s", cut, tale(h.said))
				}
				i = at(t, dir, "v1.1.0", h)
				if err := i.Settle(ctxOf(t)); err != nil {
					t.Fatal(err)
				}
				if s := finish(t, i); s.Phase != "ready" || !s.Record.Closed || gateways() || h.serves() == "" || h.wrong != "" {
					t.Fatalf("cut %d: %+v %+v; %s\n%s", cut, s, s.Problem, h.wrong, tale(h.said))
				}
			}
			if err := i.OpenAccess(ctxOf(t)); err != nil {
				t.Fatal(err)
			}
			if s := finish(t, i); s.Phase != "ready" || !gateways() || h.wrong != "" {
				t.Fatalf("cut %d, opened: %+v %+v; %s", cut, s, s.Problem, h.wrong)
			}
		}
	})
}

// What the closed version shares with the server that still runs, it may only read.
func TestAClosedVersionWritesOnlyToItsCopy(t *testing.T) {
	text := ""
	for _, name := range []string{mainFile, "docker-compose.acme.yml"} {
		b, err := proxy.ServerFiles.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		text += string(b)
	}
	for _, service := range core {
		for _, block := range regexp.MustCompile(`(?m)^  `+service+`:\n(?:    .*\n|\s*\n|  +#.*\n)*`).FindAllString(text, -1) {
			for _, m := range regexp.MustCompile(`(?m)^      - ([a-z_-]+):(/\S+)$`).FindAllStringSubmatch(block, -1) {
				if !slices.Contains(copiedVolumes, m[1]) && !strings.HasSuffix(m[2], ":ro") {
					t.Errorf("%s writes to %s", service, m[1])
				}
			}
		}
	}
}

// tale is what was said to the engine, short enough to read.
func tale(said []string) string {
	var b strings.Builder
	for n, line := range said {
		line = regexp.MustCompile(`0{20,}`).ReplaceAllString(line, "")
		if len(line) > 160 {
			line = line[:50] + " … " + line[len(line)-100:]
		}
		fmt.Fprintf(&b, "%d %s\n", n, strings.ReplaceAll(line, "\n", " "))
	}
	return b.String()
}

// People send on what the page shows when something failed.
func TestNoSecretIsInWhatThePageShows(t *testing.T) {
	h, dir := livedIn(t, false)
	env, err := readEnv(dir)
	if err != nil {
		t.Fatal(err)
	}
	password := env["POSTGRES_PASSWORD"]
	if len(password) < 16 {
		t.Fatalf("the password of the database is %q", password)
	}
	f, err := os.OpenFile(filepath.Join(dir, envFile), os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString("AWS_SECRET_ACCESS_KEY=\"abcdefgh12345678\"\n")
	_ = f.Close()
	h.refuse, h.reason = "check-update.js all", "url postgres://neronet:"+password+"@postgres, abcdefgh12345678 "+strings.Repeat("x", 3950)
	s := update(t, at(t, dir, "v1.1.0", h))
	if s.Problem == nil || !strings.Contains(s.Log, "xxxx") || strings.Contains(s.Log, password[len(password)-6:]) || strings.Contains(s.Log, "12345678") {
		t.Errorf("%+v: %.200s", s.Problem, s.Log)
	}
}
