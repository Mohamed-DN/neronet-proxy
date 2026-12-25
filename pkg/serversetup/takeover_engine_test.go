//go:build engine

package serversetup

import (
	"bytes"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	proxy "github.com/sovereign/proxy/v4"

	"github.com/sovereign/proxy/v4/internal/durable"
)

const oldProject, newProject = "neronet-by-hand-test", "neronet-server-test-d"

// byHand starts a server as somebody does who has the repository: a few files, one of their own, and settings of which
// half are in .env and half in the shell.
func byHand(t *testing.T, dir string, images Images) {
	t.Helper()
	files := []string{"docker-compose.yml", "docker-compose.gateway.yml", "docker-compose.gateway-awg.yml", "images.yml"}
	for _, name := range files[:3] {
		text, err := proxy.ServerFiles.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, name), text, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	own := "services:\n  backend:\n    image: " + images.Backend + "\n  frontend:\n    image: " + images.Frontend + "\n  gateway:\n    image: " + images.Node +
		"\n  backup:\n    image: " + images.Backup + "\n    volumes:\n      - ${MY_KEYS}:/keys:ro\n"
	if err := errors.Join(
		os.WriteFile(filepath.Join(dir, "images.yml"), []byte(own), 0o600),
		os.MkdirAll(filepath.Join(dir, "certs"), 0o755),
		os.Mkdir(filepath.Join(dir, "keys"), 0o755),
		writeEnv(dir, Settings{Reach: Home, Address: "127.0.0.1"}, nil),
		writeCerts(filepath.Join(dir, "certs"), Settings{Reach: Home, Address: "127.0.0.1"}, time.Now()),
	); err != nil {
		t.Fatal(err)
	}
	args := []string{"compose", "--project-name", oldProject, "--profile", "backup"}
	for _, name := range files {
		args = append(args, "--file", name)
	}
	compose := func(more ...string) {
		t.Helper()
		cmd := exec.Command("docker", append(slices.Clone(args), more...)...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(), "NERONET_CONSOLE_PORT=19443", "NERONET_API_PORT=19081", "NERONET_GATEWAY_PORT=52820", "NERONET_AWG_PORT=52821", "MY_KEYS="+filepath.Join(dir, "keys"))
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%v: %v\n%s", more, err, out)
		}
	}
	t.Cleanup(func() { compose("down", "--volumes") })
	compose("up", "--detach", "--no-build", "--wait", "--wait-timeout", "300")
	who, _ := json.Marshal(me)
	cmd := exec.Command("docker", "exec", "--interactive", oldProject+"-backend-1", "node", "scripts/first-setup.js")
	cmd.Stdin = bytes.NewReader(who)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
}

func docker(t *testing.T, args ...string) string {
	t.Helper()
	out, err := exec.Command("docker", args...).Output()
	if err != nil {
		t.Fatalf("docker %v: %v", args, err)
	}
	return strings.TrimSpace(string(out))
}

// up are the services of a project that run.
func up(t *testing.T, project string) []string {
	t.Helper()
	return strings.Fields(docker(t, "ps", "--filter", "label="+projectLabel+"="+project, "--format", `{{.Label "com.docker.compose.service"}}`))
}

// comesBack waits until a server answers that nobody has started.
func comesBack(t *testing.T, project string) {
	t.Helper()
	for range 180 {
		if exec.Command("docker", "exec", project+"-frontend-1", "wget", "-q", "--spider", "http://127.0.0.1:8090/healthz").Run() == nil &&
			exec.Command("docker", "exec", project+"-backend-1", "node", "-e", "fetch('http://127.0.0.1:8081/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))").Run() == nil {
			return
		}
		time.Sleep(time.Second)
	}
	t.Fatalf("%s does not come back by itself", project)
}

// cut is what NERONET_TEST_CUT says takes the power away and gives it back: the engine is killed and started.
func cut(t *testing.T) {
	t.Helper()
	if out, err := exec.Command("sh", "-c", os.Getenv("NERONET_TEST_CUT")).CombinedOutput(); err != nil {
		t.Fatalf("the cut: %v\n%s", err, out)
	}
	for range 60 {
		if exec.Command("docker", "version").Run() == nil {
			return
		}
		time.Sleep(time.Second)
	}
	t.Fatal("the engine does not come back")
}

// TestTakeOverInAProgram is not a test: it is the program that TestEngineTakeOver kills.
func TestTakeOverInAProgram(t *testing.T) {
	dir := os.Getenv("NERONET_TEST_TAKE_OVER_IN")
	if dir == "" {
		t.Skip("started by TestEngineTakeOver")
	}
	i := realAt(t, "v1.0.0", dir, newProject, realImages(t))
	if err := i.TakeOver(ctx, oldProject); err != nil {
		t.Fatal(err)
	}
	for s := i.Status(); ; s = i.Status() {
		if err := durable.Write(filepath.Join(dir, "step"), []byte(s.Phase+" "+s.Step), 0o600); err != nil {
			t.Fatal(err)
		}
		if s.Phase == "failed" {
			t.Fatalf("%+v %s", s.Problem, s.Log)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestEngineTakeOver(t *testing.T) {
	images := realImages(t)
	if os.Getenv("NERONET_TEST_CUT") == "" {
		t.Fatal("set NERONET_TEST_CUT to the command that kills the engine and starts it again")
	}
	oldDir, dir := t.TempDir(), t.TempDir()
	const url = "https://127.0.0.1:19443"
	ca := filepath.Join(oldDir, "certs", "ca.crt")
	byHand(t, oldDir, images)
	signIn(t, url, ca, nil)
	id := func(project string) string {
		return docker(t, "exec", project+"-postgres-1", "psql", "-U", "neronet", "-d", "neronet_db", "-Atc", "SELECT id FROM nodes")
	}
	gateway := id(oldProject)
	if gateway == "" {
		t.Fatal("the old gateway has not reported")
	}
	if mine := os.Getenv("NERONET_TEST_UNIT"); mine != "" {
		// With Podman somebody's own unit starts the old server with the machine.
		units, err := systemd{}.folder()
		if err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(units, 0o755); err != nil {
			t.Fatal(err)
		}
		text := "[Unit]\nDescription=by hand\n[Service]\nType=oneshot\nExecStart=podman start --all --filter label=" + projectLabel + "=" + oldProject + "\n[Install]\nWantedBy=default.target multi-user.target\n"
		if err := os.WriteFile(filepath.Join(units, mine), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = systemd{}.Remove(ctx, mine) })
		if err := (systemd{}).Switch(ctx, true, mine); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = systemd{}.Remove(ctx, newProject+".service") })
	}
	was := map[string]string{}
	for _, name := range strings.Fields(docker(t, "ps", "--quiet", "--filter", "label="+projectLabel+"="+oldProject)) {
		was[name] = docker(t, "inspect", "--format", "{{.HostConfig.RestartPolicy.Name}}", name)
	}

	// The power goes in the middle, once while the data is copied and once while the new server starts.
	for _, step := range []string{"carry", "start", "switch"} {
		program := exec.Command(os.Args[0], "-test.run", "^TestTakeOverInAProgram$")
		program.Env = append(os.Environ(), "NERONET_TEST_TAKE_OVER_IN="+dir)
		var said bytes.Buffer
		program.Stdout, program.Stderr = &said, &said
		_ = os.Remove(filepath.Join(dir, "step"))
		if err := program.Start(); err != nil {
			t.Fatal(err)
		}
		for began := time.Now(); ; time.Sleep(10 * time.Millisecond) {
			b, _ := os.ReadFile(filepath.Join(dir, "step"))
			if string(b) == "working "+step {
				break
			}
			if strings.HasPrefix(string(b), "failed") || time.Since(began) > 10*time.Minute {
				t.Fatalf("waiting for %s: %s\n%s", step, b, said.String())
			}
		}
		if step == "start" {
			time.Sleep(8 * time.Second) // some of its containers run
		}
		_ = program.Process.Kill()
		_ = program.Wait()
		cut(t)
		after := realAt(t, "v1.0.0", dir, newProject, images)
		if step == "switch" {
			// Which of the two depends on the moment, and it can have been the one between two commands.
			settle(t, "putting things in order", after, home0, settled(after))
		} else {
			comesBack(t, oldProject)
			if there := up(t, newProject); len(there) > 0 {
				t.Fatalf("cut at %s: %v of the new server started as well", step, there)
			}
			signIn(t, url, ca, nil)
			if err := after.Settle(ctx); err != nil {
				t.Fatal(err)
			}
			for after.Status().Phase == "working" {
				time.Sleep(100 * time.Millisecond)
			}
			if s := after.Status(); s.Phase != "new" || !s.GivenBack {
				t.Fatalf("after the cut at %s: %+v %+v", step, s, s.Problem)
			}
			now := map[string]string{}
			for name := range was {
				now[name] = docker(t, "inspect", "--format", "{{.HostConfig.RestartPolicy.Name}}", name)
			}
			if !maps.Equal(was, now) {
				t.Fatalf("the old server starts in another way than before: %v, was %v", now, was)
			}
		}
		if a, b := up(t, oldProject), up(t, newProject); len(a) > 0 && len(b) > 0 {
			t.Fatalf("both servers run: %v and %v", a, b)
		}
	}

	i := realAt(t, "v1.0.0", dir, newProject, images)
	if i.Status().Phase == "new" {
		found, err := i.Old(ctx)
		if err != nil || !slices.ContainsFunc(found, func(f Found) bool { return f.Project == oldProject && f.Problem == nil && f.Folder == oldDir }) {
			t.Fatalf("found %+v, %v", found, err)
		}
		settle(t, "the takeover", i, home0, i.TakeOver(ctx, oldProject))
	}
	s := i.Status().Record.Settings
	defer remove(t, i, s)
	comesBack(t, newProject)
	signIn(t, url, ca, nil)
	if now := id(newProject); now != gateway {
		t.Errorf("the devices were %q and are %q", gateway, now)
	}
	if there := up(t, oldProject); len(there) > 0 {
		t.Errorf("of the old server %v runs", there)
	}
	cut(t)
	comesBack(t, newProject)
	signIn(t, url, ca, nil)
	if there := up(t, oldProject); len(there) > 0 {
		t.Errorf("after a cut, %v of the old server runs", there)
	}
	newer := realAt(t, "v1.0.1", dir, newProject, images)
	settle(t, "an update", newer, s, newer.Update(ctx))
	signIn(t, url, ca, nil)

	role := func() string {
		return docker(t, "exec", newProject+"-postgres-1", "psql", "-U", "neronet", "-d", "neronet_db", "-Atc", "SELECT role FROM nodes")
	}
	settle(t, "the way out", newer, s, newer.SetExit(ctx, true))
	if got := role(); got != "EXIT_BRIDGE" {
		t.Errorf("the gateway is %s", got)
	}
	secret, err := readEnv(dir)
	if err != nil {
		t.Fatal(err)
	}
	// The console answers a path it does not know with its own page, and the tunnel anything but that.
	tunnel := func() bool {
		out, _ := exec.Command("docker", "exec", newProject+"-frontend-1", "wget", "-q", "-O", "-", "--no-check-certificate", "https://127.0.0.1:8443/"+secret["NERONET_WSS_PATH_PREFIX"]+"/events").CombinedOutput()
		return !strings.Contains(string(out), "<html")
	}
	if tunnel() {
		t.Error("the way in is there before anybody opened it")
	}
	settle(t, "the ways in", newer, s, newer.SetStrict(ctx, true))
	if used, err := newer.Used(ctx); err != nil || len(used) != 0 {
		t.Errorf("used %v, %v", used, err)
	}
	if !tunnel() || !slices.Contains(up(t, newProject), "wstunnel") {
		t.Errorf("no tunnel behind the console; %v run", up(t, newProject))
	}
	signIn(t, url, ca, nil)
	settle(t, "no ways in", newer, s, newer.SetStrict(ctx, false))
	settle(t, "no way out", newer, s, newer.SetExit(ctx, false))
	if tunnel() || slices.Contains(up(t, newProject), "wstunnel") || role() != "CLIENT_ORIGIN" {
		t.Errorf("still open; %v run, the gateway is %s", up(t, newProject), role())
	}
	signIn(t, url, ca, nil)
}

var home0 = Settings{Reach: Kept, Kept: []string{"docker-compose.gateway.yml"}}

func settled(i *Installer) error {
	err := i.Settle(ctx)
	for i.Status().Phase == "working" {
		time.Sleep(100 * time.Millisecond)
	}
	// Given back is as good as finished.
	i.set(func(s *Status) {
		if s.Phase == "new" {
			s.Phase = "ready"
		}
	})
	return err
}
