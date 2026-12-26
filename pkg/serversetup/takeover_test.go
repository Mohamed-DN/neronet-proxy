package serversetup

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

// machine is a computer with a container engine that keeps to the rules that matter here: which containers start with
// it, what is in which volume, and that the power can go before or after any command.
type machine struct {
	podman     bool
	containers []*box
	volumes    map[string]string // what is in them
	images     []string          // the migrations the new images know
	unit       string            // the project that our unit starts
	units      map[string]bool   // the person's units, and whether they are on
	free       string
	refuse     string // the command that fails
	late       int    // commands until the first stop is carried out, whose own command was ended
	going      *box   // is stopped then
	left       int    // commands until the power goes; negative is never
	off        bool
	said       []string
	both       bool   // two servers have run together
	word       string // in the file that keeps the new server's backend closed
	open       bool   // the new server has answered people
	folder     string
	named      string            // a volume with a name of its own in the person's file, which no container holds
	elsewhere  map[string]string // volumes that are a place somebody gave them
}

type box struct {
	id, service, project, policy string
	running                      bool
	stopped                      bool // by somebody, not by the power
	volumes                      map[string]string
	env                          []string
	files                        string
	folder                       string
	ports                        map[string][]binding
	binds                        map[string]string
	readOnly                     bool // the binds
	version                      string
}

var errPower = errors.New("the power is gone")

// does counts a command, and is where the power goes: half of the times before it did anything, half after.
func (m *machine) does(line string, what func() (string, error)) (string, error) {
	if m.off {
		return "", errPower
	}
	m.said = append(m.said, line)
	if m.going != nil {
		if m.late--; m.late == 0 {
			m.going.running, m.going.stopped = false, true
		}
	}
	if m.left == 0 {
		m.off = true
		return "", errPower
	}
	if m.refuse != "" && slices.ContainsFunc(strings.Split(m.refuse, "|"), func(s string) bool { return strings.Contains(line, s) }) {
		return "the reason", errors.New("exit status 1")
	}
	out, err := what()
	if m.left == 1 {
		m.off = true
		return "", errPower
	}
	m.left = max(m.left-2, -1)
	if m.serves("home") && m.serves(Project) {
		m.both = true
	}
	if m.serves(Project) && m.word != "trial" {
		m.open = true
	}
	return out, err
}

// powered is what the machine does by itself when the power comes back.
func (m *machine) powered() {
	m.off, m.left = false, -1
	for _, c := range m.containers {
		was := c.running
		c.running = false
		switch {
		case m.podman:
			c.running = c.project == m.unit || (c.project == "home" && m.units["mine.service"])
		case c.policy == "always", c.policy == "unless-stopped" && was && !c.stopped:
			c.running = true
		}
	}
}

func (m *machine) serves(project string) bool {
	n := 0
	for _, c := range m.containers {
		if c.project == project && c.running && slices.Contains(needed, c.service) {
			n++
		}
	}
	return n == len(needed)
}

func (m *machine) find(id string) *box {
	return m.containers[slices.IndexFunc(m.containers, func(c *box) bool { return c.id == id })]
}

func (m *machine) Check(context.Context) error {
	if m.off {
		return &Problem{Code: "engine_stopped"}
	}
	return nil
}
func (m *machine) Project() string                      { return Project }
func (m *machine) Named(string) Engine                  { return m }
func (m *machine) Podman(context.Context) (bool, error) { return m.podman, nil }
func (m *machine) Holds(context.Context) (bool, []string, error) {
	there := slices.ContainsFunc(m.containers, func(c *box) bool { return c.project == Project })
	return there, nil, nil
}

func (m *machine) Run(_ context.Context, pipes Pipes, args ...string) (string, error) {
	line := strings.Join(args, " ")
	out, err := m.does(line, func() (string, error) { return m.run(line, args) })
	if pipes.Out != nil && err == nil {
		_, err = pipes.Out.Write([]byte(out))
		return "", err
	}
	return out, err
}

func (m *machine) run(line string, args []string) (string, error) {
	switch args[0] {
	case "ps":
		label := strings.TrimPrefix(args[len(args)-1], "label=com.docker.compose.")
		var ids []string
		for _, c := range m.containers {
			if label == "service="+c.service || label == "project="+c.project {
				ids = append(ids, c.id)
			}
		}
		return strings.Join(ids, "\n"), nil
	case "inspect":
		all := []map[string]any{}
		for _, id := range args[3:] {
			all = append(all, m.find(id).inspected())
		}
		b, err := json.Marshal(all)
		return string(b), err
	case "update":
		if m.podman {
			return "", errors.New("this Podman cannot do that")
		}
		for _, id := range args[2:] {
			m.find(id).policy = strings.TrimPrefix(args[1], "--restart=")
		}
	case "stop":
		c := m.find(args[3])
		if m.late > 0 && m.going == nil {
			m.going = c
			return "", errors.New("context canceled")
		}
		c.running, c.stopped = false, true
	case "start":
		c := m.find(args[1])
		c.running, c.stopped = true, false
	case "rm":
		m.containers = slices.DeleteFunc(m.containers, func(c *box) bool { return slices.Contains(args[2:], c.id) })
	case "network":
		return "", nil
	case "volume":
		switch args[1] {
		case "ls": // those that Compose made for the project
			names := slices.Collect(maps.Keys(m.volumes))
			return strings.Join(slices.DeleteFunc(names, func(name string) bool { return !strings.HasPrefix(name, Project) }), "\n"), nil
		case "rm":
			for _, name := range args[2:] {
				delete(m.volumes, name)
			}
			return "", nil
		}
		return volumesInspected(args[2:], m.elsewhere)
	case "exec":
		return "001_a.sql\n002_b.sql\n", nil
	case "run":
		if strings.Contains(line, "db/migrations") {
			return strings.Join(m.images, "\n"), nil
		}
		if strings.Contains(line, "du -sk") {
			return "2048\n" + m.free + "\n", nil
		}
		if at := regexp.MustCompile(`--volume (\S+_backend_data):/data`).FindStringSubmatch(line); at != nil {
			switch {
			case strings.Contains(line, "echo trial"):
				m.word = "trial"
			case strings.Contains(line, "echo checked"):
				m.word = "checked"
			case strings.Contains(line, "seq"):
				m.word = ""
			default:
				return "", fmt.Errorf("what is %q?", line)
			}
			return "", nil
		}
		vols := regexp.MustCompile(`--volume (\S+):/old:ro --volume (\S+):/new `).FindStringSubmatch(line)
		for _, c := range m.containers {
			if c.running && slices.Contains(slices.Collect(maps.Values(c.volumes)), vols[1]) {
				return "", fmt.Errorf("%s is copied while %s runs", vols[1], c.service)
			}
		}
		m.volumes[vols[2]] = m.volumes[vols[1]]
	default:
		return "", fmt.Errorf("what is %q?", line)
	}
	return "", nil
}

func volumesInspected(names []string, elsewhere map[string]string) (string, error) {
	var all []map[string]any
	for _, name := range names {
		v := map[string]any{"Name": name, "Driver": "local", "Options": nil}
		if at := elsewhere[name]; at != "" {
			v["Options"] = map[string]string{"type": "none", "o": "bind", "device": at}
		}
		all = append(all, v)
	}
	b, err := json.Marshal(all)
	return string(b), err
}

func (c *box) inspected() map[string]any {
	mounts := []mount{}
	for at, name := range c.volumes {
		mounts = append(mounts, mount{"volume", name, "/var/lib/" + name, at, true})
	}
	for at, from := range c.binds {
		mounts = append(mounts, mount{"bind", "", from, at, !c.readOnly})
	}
	return map[string]any{
		"Id": c.id, "State": map[string]any{"Running": c.running}, "Mounts": mounts,
		"Config": map[string]any{"Env": c.env, "Labels": map[string]string{
			"com.docker.compose.service": c.service, "com.docker.compose.project": c.project,
			"com.docker.compose.project.working_dir": c.folder, "com.docker.compose.project.config_files": c.files,
		}},
		"HostConfig": map[string]any{"RestartPolicy": map[string]string{"Name": c.policy}, "PortBindings": c.ports},
	}
}

func (m *machine) Compose(_ context.Context, dir string, files []string, _ Pipes, args ...string) (string, error) {
	line := "compose " + strings.Join(args, " ")
	return m.does(line, func() (string, error) {
		for _, name := range append(slices.Clone(files), envFile) {
			if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
				return "", err
			}
		}
		policy := restartOf(dir)
		if slices.Contains(files, trial) {
			policy = "no"
		}
		switch {
		case strings.Contains(line, " create "):
			m.create(policy)
		case strings.Contains(line, " rm "):
			m.containers = slices.DeleteFunc(m.containers, func(c *box) bool { return c.project == Project && !c.running })
		case strings.Contains(line, " up "):
			m.create(policy)
			for _, c := range m.containers {
				if c.project == Project && (c.service != "backup") != strings.HasSuffix(line, " backup") {
					for _, o := range m.containers {
						if o.project != Project && o.running && len(o.ports) > 0 && len(c.ports) > 0 && o.service == c.service {
							return "", errors.New("the port is taken")
						}
					}
					c.running = true
				}
			}
		case strings.Contains(line, " ps "):
			var ids []string
			for _, c := range m.containers {
				if c.project == Project {
					ids = append(ids, c.id)
				}
			}
			return strings.Join(ids, "\n"), nil
		case strings.Contains(line, " logs "):
			return "Node ID: pk_0123", nil
		case strings.Contains(line, " down "):
			m.containers = slices.DeleteFunc(m.containers, func(c *box) bool { return c.project == Project })
			if strings.Contains(line, "--volumes") {
				// As Compose 2 does: every volume of the files goes that no container holds, whoever made it.
				maps.DeleteFunc(m.volumes, func(name, _ string) bool { return strings.HasPrefix(name, Project) || name == m.named })
			}
		}
		return "", nil
	})
}

// quoted is a value as it stands in .env: a path of Windows needs the quotes.
func quoted(value string) string {
	if plainRE.MatchString(value) {
		return value
	}
	return "'" + value + "'"
}

// restartOf is what the Compose files make of the settings in a folder.
func restartOf(dir string) string {
	if env, err := readEnv(dir); err == nil && env[restartSetting] != "" {
		return env[restartSetting]
	}
	return "unless-stopped"
}

func (m *machine) create(policy string) {
	for _, old := range slices.Clone(m.containers) {
		if old.project == Project || slices.ContainsFunc(m.containers, func(c *box) bool { return c.project == Project && c.service == old.service }) {
			continue
		}
		c := *old
		c.id, c.project, c.policy, c.running, c.stopped = id(100+slices.Index(inOrder, c.service)), Project, policy, false, false
		c.volumes = map[string]string{}
		for at, name := range old.volumes {
			c.volumes[at] = Project + strings.TrimPrefix(name, "home")
			if _, ok := m.volumes[c.volumes[at]]; !ok {
				m.volumes[c.volumes[at]] = "empty"
			}
		}
		m.containers = append(m.containers, &c)
	}
}

func id(n int) string { return fmt.Sprintf("%064x", n) }

// As a starter: the machine's own way to start things.
func (m *machine) Here(context.Context) bool     { return true }
func (m *machine) Restarts(context.Context) bool { return false }
func (m *machine) unitDo(line string, f func()) error {
	_, err := m.does(line, func() (string, error) { f(); return "", nil })
	return err
}

type machineBoot struct{ *machine }

func (m machineBoot) Project(string) (string, error) { return m.unit, nil }
func (m machineBoot) Set(_ context.Context, _, project string) error {
	return m.unitDo("unit "+project, func() { m.unit = project })
}
func (m machineBoot) Remove(context.Context, string) error {
	return m.unitDo("no unit", func() { m.unit = "" })
}
func (m machineBoot) Others(context.Context, string, string) ([]string, error) {
	return []string{"mine.service"}, nil
}
func (m machineBoot) Switch(_ context.Context, on bool, _ ...string) error {
	return m.unitDo("mine", func() { m.units["mine.service"] = on })
}

// oldMachine has a server that somebody started by hand, with settings that are in no file.
func oldMachine(t *testing.T, podman bool) *machine {
	t.Helper()
	dir := t.TempDir()
	for name, text := range map[string]string{
		".env":             "POSTGRES_PASSWORD=postgres-of-old\nSOVEREIGN_JWT_SECRET=jwt-secret-of-old\nCOMPOSE_PROJECT_NAME=home\nMINE=kept\n",
		"certs/server.crt": "c", "certs/server.key": "k", "certs/ca.crt": "a",
		"second.yml": "services:\n  backup:\n    volumes:\n      - ${SECOND_KEY}:/key:ro\n",
	} {
		if err := errors.Join(os.MkdirAll(filepath.Dir(filepath.Join(dir, name)), 0o755), os.WriteFile(filepath.Join(dir, name), []byte(text), 0o600)); err != nil {
			t.Fatal(err)
		}
	}
	in := func(name string) string { return filepath.Join(dir, name) }
	m := &machine{podman: podman, folder: dir, left: -1, images: []string{"001_a.sql", "002_b.sql", "003_c.sql"}, free: "9000000", volumes: map[string]string{}, units: map[string]bool{"mine.service": podman}}
	files := strings.Join([]string{in("docker-compose.yml"), in("docker-compose.proxy.yml"), in("docker-compose.gateway.yml"), in("docker-compose.gateway-awg.yml"), in("second.yml")}, ",")
	add := func(service string, volumes map[string]string, ports map[string][]binding, binds map[string]string, env ...string) {
		for _, name := range volumes {
			m.volumes[name] = "the data in " + name
		}
		m.containers = append(m.containers, &box{
			id: id(len(m.containers) + 1), service: service, project: "home", policy: "unless-stopped", running: true,
			volumes: volumes, env: env, files: files, folder: dir, ports: ports, binds: binds,
		})
	}
	add("backup", map[string]string{"/repo": "home_backup_repo"}, nil, map[string]string{"/key": in("second.yml")}, "NERONET_BACKUP_SECONDARY=sftp:me@elsewhere:/backups")
	add("frontend", nil, map[string][]binding{"8443/tcp": {{"192.168.1.10", "9443"}}},
		map[string]string{"/run/secrets/console_tls_cert": in("certs/server.crt"), "/run/secrets/console_tls_key": in("certs/server.key")}, "NERONET_TRUSTED_PROXY=192.168.1.2")
	add("gateway", map[string]string{"/var/lib/neronet": "home_identity-gateway"}, map[string][]binding{"51830/udp": {{"", "51820"}}, "51821/udp": {{"", "51821"}}},
		map[string]string{"/run/secrets/control_plane_ca": in("certs/ca.crt")}, "SOVEREIGN_LAN_NETWORKS=192.168.1.0/24", "SOVEREIGN_AWG_LISTEN=:51821")
	add("backend", map[string]string{"/app/data": "home_backend_data"}, nil, nil,
		"SOVEREIGN_JWT_SECRET=jwt-secret-of-old", "CORS_ORIGIN=https://vpn.example.org", "SOVEREIGN_REFRESH_SECRET=with a $ and a space")
	add("valkey", map[string]string{"/data": "home_valkey_data"}, nil, nil)
	add("postgres", map[string]string{"/var/lib/postgresql": "home_postgres_data"}, nil, nil, "POSTGRES_PASSWORD=postgres-of-old")
	return m
}

func openOn(t *testing.T, dir string, m *machine) *Installer {
	t.Helper()
	i := open(t, dir, m)
	i.boot, i.wait = machineBoot{m}, 10*time.Microsecond
	return i
}

func oldData(m *machine) map[string]string {
	data := maps.Clone(m.volumes)
	maps.DeleteFunc(data, func(name, _ string) bool { return !strings.HasPrefix(name, "home") })
	return data
}

func both(t *testing.T, test func(t *testing.T, podman bool)) {
	t.Run("docker", func(t *testing.T) { test(t, false) })
	t.Run("podman", func(t *testing.T) { test(t, true) })
}

func TestAServerStartedByHandIsTakenOver(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		m := oldMachine(t, podman)
		before := oldData(m)
		dir := t.TempDir()
		i := openOn(t, dir, m)
		found, err := i.Old(ctxOf(t))
		if err != nil || len(found) != 1 || found[0] != (Found{Project: "home", Folder: m.folder, Site: "https://vpn.example.org"}) {
			t.Fatalf("found %+v, %v", found, err)
		}
		if err := i.TakeOver(ctxOf(t), "home"); err != nil {
			t.Fatal(err)
		}
		s := finish(t, i)
		if s.Phase != "ready" || !s.Record.Ready || s.URL != "https://vpn.example.org" || s.Record.Old == nil || s.Record.Old.Folder != m.folder {
			t.Fatalf("%+v %+v", s, s.Problem)
		}
		if !m.serves(Project) || m.serves("home") || m.both {
			t.Fatal("not one server, the new one")
		}
		if !maps.Equal(before, oldData(m)) {
			t.Fatal("the old data has changed")
		}
		for name, data := range before {
			if m.volumes[Project+strings.TrimPrefix(name, "home")] != data {
				t.Errorf("%s did not come along", name)
			}
		}
		env, err := os.ReadFile(filepath.Join(dir, envFile))
		if err != nil {
			t.Fatal(err)
		}
		for _, line := range []string{
			"POSTGRES_PASSWORD=postgres-of-old", "SOVEREIGN_REFRESH_SECRET='with a $ and a space'", "NERONET_CONSOLE_BIND=192.168.1.10",
			"NERONET_CONSOLE_PORT=9443", "NERONET_GATEWAY_PORT=51820", "NERONET_AWG_PORT=51821", "NERONET_LAN_NETWORKS=192.168.1.0/24",
			"NERONET_BACKUP_SECONDARY=sftp:me@elsewhere:/backups", "NERONET_TRUSTED_PROXY=192.168.1.2", "MINE=kept",
			"SECOND_KEY=" + quoted(filepath.Join(m.folder, "second.yml")),
		} {
			if !slices.Contains(strings.Split(string(env), "\n"), line) {
				t.Errorf("%s is missing in\n%s", line, env)
			}
		}
		if strings.Contains(string(env), "COMPOSE_PROJECT_NAME") {
			t.Error("the name of the old project came along")
		}
		// The keys stay where they are.
		if _, err := os.Stat(filepath.Join(dir, "certs")); err == nil {
			t.Error("there is a second place for certificates")
		}
		over, _ := os.ReadFile(filepath.Join(dir, overlay))
		if !strings.Contains(string(over), strings.Trim(strconv.Quote(filepath.Join("certs", "server.key")), `"`)) || strings.Contains(string(over), "ports:") {
			t.Errorf("the overlay:\n%s", over)
		}
		m.powered()
		if !m.serves(Project) || m.serves("home") {
			t.Error("after a power cut it is not the new server that comes back")
		}
		if next := openOn(t, dir, m); next.Unsettled() || next.Status().Phase != "ready" {
			t.Errorf("opened again: %+v", next.Status())
		}
	})
}

// The power goes before and after every single command. Each time one whole server has to be there when it comes back,
// without anybody's help, and opening the program has to end with one that is complete.
func TestAPowerCutAtEveryStepOfATakeover(t *testing.T) {
	t.Parallel()
	both(t, func(t *testing.T, podman bool) {
		neither := 0
		for cut := 0; ; cut++ {
			if cut > 400 {
				t.Fatal("the takeover does not end")
			}
			m := oldMachine(t, podman)
			before := oldData(m)
			dir := t.TempDir()
			i := openOn(t, dir, m)
			m.left = cut
			err := i.TakeOver(ctxOf(t), "home")
			if err == nil {
				finish(t, i)
			}
			if !m.off {
				t.Logf("%d places to cut, in %d nothing started by itself", cut, neither)
				if neither > 2 {
					t.Error("too many moments without a server")
				}
				return
			}
			last := m.said[len(m.said)-1]
			m.powered()
			oldRuns, newRuns := m.serves("home"), m.serves(Project)
			if oldRuns && newRuns {
				t.Fatalf("cut %d at %q: both servers start", cut, last)
			}
			if !oldRuns && !newRuns {
				neither++
				if podman || !strings.HasPrefix(last, "update") {
					t.Fatalf("cut %d at %q: no server starts", cut, last)
				}
			}
			again := openOn(t, dir, m)
			if err := again.Settle(ctxOf(t)); err != nil {
				t.Fatalf("cut %d at %q: %v", cut, last, err)
			}
			s := finish(t, again)
			if s.Phase == "failed" || m.serves("home") == m.serves(Project) || m.both {
				t.Fatalf("cut %d at %q: after opening the program again %+v %+v, old %v, new %v", cut, last, s, s.Problem, m.serves("home"), m.serves(Project))
			}
			if !maps.Equal(before, oldData(m)) {
				t.Fatalf("cut %d at %q: the old data has changed", cut, last)
			}
			if m.serves(Project) && m.word == "trial" {
				t.Fatalf("cut %d at %q: the new server is still closed to people", cut, last)
			}
			if m.serves("home") && m.open {
				t.Fatalf("cut %d at %q: what people did in the new server is lost", cut, last)
			}
			if m.serves("home") {
				for _, c := range m.containers {
					if c.policy != "unless-stopped" || c.project != "home" {
						t.Fatalf("cut %d at %q: the old server is not as it was: %+v", cut, last, c)
					}
				}
				if podman && (m.unit != "" || !m.units["mine.service"]) {
					t.Fatalf("cut %d at %q: what started the old server is not as it was", cut, last)
				}
				// And then it works.
				if err := again.TakeOver(ctxOf(t), "home"); err != nil {
					t.Fatal(err)
				}
				finish(t, again)
			}
			m.powered()
			if !m.serves(Project) || m.serves("home") {
				t.Fatalf("cut %d at %q: at the end it is not the new server", cut, last)
			}
		}
	})
}

func TestATakeoverThatFailsGivesTheOldServerBack(t *testing.T) {
	for _, refuse := range []string{"pull", " create ", "du -sk", "stop --time 60 " + id(6), "diff -r", " up ", "compose logs", "--profile backup up", "echo trial"} {
		both(t, func(t *testing.T, podman bool) {
			m := oldMachine(t, podman)
			m.refuse = refuse
			i := openOn(t, t.TempDir(), m)
			if err := i.TakeOver(ctxOf(t), "home"); err != nil {
				t.Fatal(err)
			}
			s := finish(t, i)
			if s.Phase != "failed" || s.Record != nil || s.Log != "the reason" || !m.serves("home") || m.both {
				t.Fatalf("%q: %+v, old %v", refuse, s, m.serves("home"))
			}
			if m.open {
				t.Errorf("%q: people could use a server that went away again", refuse)
			}
			m.powered()
			if !m.serves("home") {
				t.Errorf("%q: the old server does not come back after a power cut", refuse)
			}
		})
	}
}

// Once the new server may have opened, a fault leaves it: somebody may have blocked a stolen phone there.
func TestATakeoverThatFailsAfterTheOpeningGoesOn(t *testing.T) {
	m := oldMachine(t, false)
	m.refuse = "echo checked"
	i := openOn(t, t.TempDir(), m)
	if err := i.TakeOver(ctxOf(t), "home"); err != nil {
		t.Fatal(err)
	}
	s := finish(t, i)
	if s.Phase != "failed" || s.Problem == nil || s.Problem.Code != "old_unsettled" || !m.serves(Project) || m.serves("home") {
		t.Fatalf("%+v %+v, new %v", s, s.Problem, m.serves(Project))
	}
	m.refuse = ""
	if err := i.Settle(ctxOf(t)); err != nil {
		t.Fatal(err)
	}
	if s := finish(t, i); s.Phase != "ready" || !m.serves(Project) || m.serves("home") || m.both {
		t.Fatalf("%+v %+v", s, s.Problem)
	}
}

// Closing the program ends the command "stop", and not the stop, which can take as long as it may.
func TestAnOldServerThatStopsLateRunsAgain(t *testing.T) {
	t.Parallel()
	both(t, func(t *testing.T, podman bool) {
		for late := 1; ; late++ {
			m := oldMachine(t, podman)
			m.late = late
			i := openOn(t, t.TempDir(), m)
			if err := i.TakeOver(ctxOf(t), "home"); err != nil {
				t.Fatal(err)
			}
			s := finish(t, i)
			if m.going == nil {
				t.Fatal("never stopped")
			}
			if m.late > 0 { // everything was over before
				if late < 30 {
					t.Errorf("nobody looked for longer than %d commands", late)
				}
				return
			}
			if s.Phase != "failed" || !m.serves("home") {
				t.Fatalf("late by %d commands: %+v, old %v", late, s, m.serves("home"))
			}
		}
	})
}

// The backups can be in a volume with a name of its own. Nothing holds it while no backup runs.
func TestATakeoverThatFailsLeavesAVolumeWithAName(t *testing.T) {
	both(t, func(t *testing.T, podman bool) {
		m := oldMachine(t, podman)
		m.containers = slices.DeleteFunc(m.containers, func(c *box) bool { return c.service == "backup" })
		m.named = "mybackups"
		m.volumes[m.named] = "all the backups"
		m.refuse = "diff -r"
		i := openOn(t, t.TempDir(), m)
		if err := i.TakeOver(ctxOf(t), "home"); err != nil {
			t.Fatal(err)
		}
		if s := finish(t, i); s.Phase != "failed" || !m.serves("home") || m.volumes["mybackups"] != "all the backups" {
			t.Fatalf("%+v, %v", s, m.volumes)
		}
		for name := range m.volumes {
			if strings.HasPrefix(name, Project) {
				t.Errorf("%s is left over", name)
			}
		}
	})
}

func TestWhatCannotBeTakenOverIsLeftAlone(t *testing.T) {
	get := func(m *machine, service string) *box {
		return m.containers[slices.IndexFunc(m.containers, func(c *box) bool { return c.service == service })]
	}
	for want, change := range map[string]func(*machine){
		"old_not_running": func(m *machine) { get(m, "gateway").running = false },
		"old_has_more":    func(m *machine) { get(m, "backup").service = "relay-de" },
		"old_own_files":   func(m *machine) { get(m, "backend").files += ",/x/with a space.yml" },
		"old_no_https":    func(m *machine) { get(m, "backend").env = []string{"SOVEREIGN_JWT_SECRET=x", "CORS_ORIGIN=http://x"} },
		"old_odd_setting": func(m *machine) { get(m, "backend").env[2] = "SOVEREIGN_REFRESH_SECRET=it's" },
		"old_unreadable":  func(m *machine) { _ = os.Remove(filepath.Join(m.folder, "certs", "ca.crt")) },
	} {
		m := oldMachine(t, false)
		change(m)
		i := openOn(t, t.TempDir(), m)
		if err := i.TakeOver(ctxOf(t), "home"); code(err) != want {
			t.Errorf("%s: %v", want, err)
		}
		if found, err := i.Old(ctxOf(t)); err != nil || len(found) != 1 || found[0].Problem == nil || found[0].Problem.Code != want {
			t.Errorf("%s: found %+v, %v", want, found, err)
		}
	}
	for want, change := range map[string]func(*machine){
		"no_room":      func(m *machine) { m.free = "400000" },
		"old_is_newer": func(m *machine) { m.images = m.images[:1] },
	} {
		m := oldMachine(t, false)
		change(m)
		i := openOn(t, t.TempDir(), m)
		if err := i.TakeOver(ctxOf(t), "home"); err != nil {
			t.Fatal(err)
		}
		if s := finish(t, i); s.Problem == nil || s.Problem.Code != want || !m.serves("home") {
			t.Errorf("%s: %+v", want, s)
		}
		if slices.ContainsFunc(m.said, func(line string) bool { return strings.HasPrefix(line, "stop") }) {
			t.Errorf("%s: the old server was stopped all the same", want)
		}
	}
}

// Data in a place that somebody chose would be one and the same for both servers: copying would delete it, and the new
// version would change the only one there is.
func TestDataInAPlaceOfItsOwnIsNeverCopied(t *testing.T) {
	get := func(m *machine, service string) *box {
		return m.containers[slices.IndexFunc(m.containers, func(c *box) bool { return c.service == service })]
	}
	for name, c := range map[string]struct {
		change func(*machine)
		taken  bool
	}{
		"a volume with a place": {change: func(m *machine) {
			m.elsewhere = map[string]string{"home_postgres_data": "/srv/pg", Project + "_postgres_data": "/srv/pg"}
		}},
		"only the old one": {change: func(m *machine) { m.elsewhere = map[string]string{"home_backend_data": "/srv/data"} }},
		"a folder": {change: func(m *machine) {
			b := get(m, "postgres")
			b.volumes, b.binds = nil, map[string]string{"/var/lib/postgresql": "/srv/pg"}
		}},
		"a folder in the volume": {change: func(m *machine) {
			get(m, "postgres").binds = map[string]string{"/var/lib/postgresql/18/docker": "/srv/pg"}
		}},
		"a folder around it": {change: func(m *machine) { get(m, "gateway").binds["/var/lib"] = "/srv/lib" }},
		"a folder that the database was told to use": {change: func(m *machine) {
			b := get(m, "postgres")
			b.env, b.binds = append(b.env, "PGDATA=/pg"), map[string]string{"/pg": "/srv/pg"}
		}},
		"a volume that the database was told to use": {change: func(m *machine) {
			b := get(m, "postgres")
			b.env = append(b.env, "PGDATA=/pg")
			b.volumes["/pg"] = "home_pg"
		}},
		"a file to read": {taken: true, change: func(m *machine) {
			b := get(m, "backend")
			b.readOnly, b.binds = true, map[string]string{"/app/data/mine.txt": m.folder + "/.env"}
		}},
	} {
		both(t, func(t *testing.T, podman bool) {
			m := oldMachine(t, podman)
			c.change(m)
			i := openOn(t, t.TempDir(), m)
			if err := i.TakeOver(ctxOf(t), "home"); err != nil {
				t.Fatal(err)
			}
			s := finish(t, i)
			if c.taken {
				if s.Phase != "ready" {
					t.Errorf("%s: %+v %+v", name, s, s.Problem)
				}
				return
			}
			if s.Problem == nil || s.Problem.Code != "old_own_files" || !m.serves("home") {
				t.Errorf("%s: %+v %+v", name, s, s.Problem)
			}
			for _, line := range m.said {
				if strings.HasPrefix(line, "stop") || strings.Contains(line, "-delete") {
					t.Errorf("%s: %s", name, line)
				}
			}
		})
	}
}

// The script that copies looks once more itself, on real folders.
func TestCopyingAFolderOntoItselfDeletesNothing(t *testing.T) {
	dir := t.TempDir()
	from, to := filepath.Join(dir, "from"), filepath.Join(dir, "to")
	if err := errors.Join(os.Mkdir(from, 0o700), os.Mkdir(to, 0o700), os.WriteFile(filepath.Join(from, "data"), []byte("all"), 0o600), os.WriteFile(filepath.Join(to, "rest"), nil, 0o600)); err != nil {
		t.Fatal(err)
	}
	copied := func(from, to string) error {
		script := strings.NewReplacer("/old", from, "/new", to).Replace(copyScript)
		return exec.Command("sh", "-ec", script).Run()
	}
	if err := copied(from, to); err != nil {
		t.Skip("this machine has other tools than the image: ", err)
	}
	if err := copied(from, from); err == nil {
		t.Error("it went ahead")
	}
	for _, at := range []string{from, to} {
		if b, _ := os.ReadFile(filepath.Join(at, "data")); string(b) != "all" {
			t.Errorf("%s: %q", at, b)
		}
	}
	if _, err := os.Stat(filepath.Join(to, "rest")); err == nil {
		t.Error("what was there before is still there")
	}
}

func TestTheFilesOfTheServerSayWhereItsDataIs(t *testing.T) {
	places := dataPlaces()
	for service, at := range map[string]string{
		"postgres": "/var/lib/postgresql", "valkey": "/data", "backend": "/app/data", "gateway": "/var/lib/neronet", "acme": "/var/lib/acme", "backup": "/cache",
	} {
		if !slices.Contains(places[service], at) {
			t.Errorf("%s: %q", service, places[service])
		}
	}
}

func TestClosingTheProgramGivesTheOldServerBack(t *testing.T) {
	m := oldMachine(t, false)
	i := openOn(t, t.TempDir(), m)
	i.Engine = waiting{m, make(chan struct{})}
	if err := i.TakeOver(ctxOf(t), "home"); err != nil {
		t.Fatal(err)
	}
	<-i.Engine.(waiting).there
	i.Abandon()
	if s := i.Status(); s.Phase != "failed" || !m.serves("home") {
		t.Fatalf("%+v", s)
	}
}

// waiting is a machine on which copying takes until somebody gives up.
type waiting struct {
	*machine
	there chan struct{}
}

func (w waiting) Run(ctx context.Context, pipes Pipes, args ...string) (string, error) {
	if strings.Contains(strings.Join(args, " "), "diff -r") {
		close(w.there)
		<-ctx.Done()
		return "", ctx.Err()
	}
	return w.machine.Run(ctx, pipes, args...)
}

func TestTheUnitThatStartsAServerIsFound(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("units are systemd's, and Windows has none")
	}
	home := t.TempDir()
	script := filepath.Join(home, "boot.sh")
	if err := os.WriteFile(script, []byte("cd ~/neronet && podman compose up -d\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	names := namesOf("home-net", filepath.Join(home, "neronet"), home)
	for unit, want := range map[string]bool{
		"[Service]\nExecStart=%h/boot.sh\n":                                               true,
		"[Service]\nExecStart=/bin/sh " + script + "\n":                                   true,
		"[Service]\nExecStart=/bin/podman compose -p home-net up -d\n":                    true,
		"[Service]\nWorkingDirectory=%h/neronet\nExecStart=/usr/bin/docker compose up\n":  true,
		"[Service]\nWorkingDirectory=%h/neronet\nExecStart=/usr/bin/rsync . /backup\n":    false,
		"[Service]\nExecStart=/usr/bin/home-net up /etc/home-net/%i.conf --kill-switch\n": false,
		"[Service]\nExecStart=/bin/podman compose -p home-net-2 up -d\n":                  false,
		"[Service]\nExecStart=/usr/bin/other --folder %h/neronet-photos\n":                false,
	} {
		if got := startsIt(unit, home, names); got != want {
			t.Errorf("%q: %v", unit, got)
		}
	}
}

func ctxOf(t *testing.T) context.Context {
	c, cancel := context.WithTimeout(context.Background(), time.Minute)
	t.Cleanup(cancel)
	return c
}
