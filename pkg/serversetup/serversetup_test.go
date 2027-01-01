package serversetup

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/homenet"
	"github.com/sovereign/proxy/v4/pkg/membership"
	"github.com/sovereign/proxy/v4/pkg/release"
	"github.com/sovereign/proxy/v4/pkg/sigbundle"
)

const password = `a long "pass$word"`

// fakeEngine answers as Compose would. fail names the command that goes wrong.
type fakeEngine struct {
	mu     sync.Mutex
	slow   chan struct{} // the server is not up before this closes
	calls  []string
	stdin  []string
	fail   string
	acme   string // what the program that asks for certificates has written
	absent error
	there  []string // the folders of the containers there are; not nil means that there is data
	signed string   // the answer about the owner's list
	early  int      // how often the gateway has not enrolled yet
	taken  int      // how often the engine finds a port in use at the start
	owned  bool     // somebody has signed in to the first account already
	second bool     // the backup is made, its copy in the second place is not
	sets   int      // how many backups there are
}

func (f *fakeEngine) Check(context.Context) error { return f.absent }

func (f *fakeEngine) Holds(context.Context) (bool, []string, error) {
	return f.there != nil, f.there, nil
}

func (f *fakeEngine) Run(_ context.Context, pipes Pipes, args ...string) (string, error) {
	switch line := strings.Join(args, " "); {
	case strings.HasPrefix(line, "volume ls --quiet --filter label="+projectLabel) && pipes.Out != nil:
		_, _ = io.WriteString(pipes.Out, Project+"_postgres_data\n")
	case strings.HasPrefix(line, "volume rm"):
		f.mu.Lock()
		f.calls = append(f.calls, line)
		f.mu.Unlock()
	}
	return "", nil
}

func (f *fakeEngine) Podman(context.Context) (bool, error) { return false, nil }

func (f *fakeEngine) Project() string { return Project }

func (f *fakeEngine) Named(string) Engine { return f }

func (f *fakeEngine) Compose(_ context.Context, dir string, files []string, pipes Pipes, args ...string) (string, error) {
	var stdin string
	if pipes.In != nil {
		b, _ := io.ReadAll(pipes.In)
		stdin = string(b)
	}
	line := strings.Join(args, " ")
	if f.slow != nil && strings.HasPrefix(line, "up") {
		<-f.slow
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, line)
	for _, name := range append(slices.Clone(files), envFile) {
		if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
			return "", err
		}
	}
	if f.taken > 0 && strings.HasPrefix(line, "up") {
		f.taken--
		return "Error response from daemon: failed to bind host port 0.0.0.0:443/tcp: address already in use", errors.New("exit status 1")
	}
	if strings.HasSuffix(line, "neronet-backup once") && f.second {
		f.sets++
		return "the second place does not answer", errors.New("exit status 1")
	}
	if strings.HasSuffix(line, "neronet-backup status") {
		if f.sets == 0 {
			return "no backup cycle has run yet\n", nil
		}
		return fmt.Sprintf("last result:      failed\nlast good backup: set 20261225T0%d0000Z, 0 min ago\nsecondary copy:   FAILED\n", f.sets), nil
	}
	if f.fail != "" && strings.Contains(line, f.fail) {
		return "the reason", errors.New("exit status 1")
	}
	switch {
	case strings.Contains(line, "resolve-set"):
		return "20260101T000000Z INFO x\n20261223T025032Z\n", nil
	case strings.Contains(line, "settle-db"):
		return "the file server NAS\n", nil
	case strings.Contains(line, "tar -C /repo -cf"):
		_, err := io.WriteString(pipes.Out, "encrypted")
		return "", err
	case strings.HasPrefix(line, "logs") && strings.HasSuffix(line, "acme"):
		return f.acme, nil
	case strings.HasPrefix(line, "logs") && strings.HasSuffix(line, "gateway"):
		return "x Node ID: pk_0123\n", nil
	case strings.HasPrefix(line, "exec"):
		f.stdin = append(f.stdin, stdin)
		if strings.Contains(stdin, `"signed"`) {
			return "NERONET-SETUP {\"signed\":" + f.signed + "}\n", nil
		}
		if strings.Contains(stdin, `"exit"`) {
			return "NERONET-SETUP {\"exit\":\"set\"}\n", nil
		}
		if strings.Contains(stdin, "gateway") {
			if f.early > 0 {
				f.early--
				return "NERONET-SETUP {\"gateway\":\"waiting\"}\n", nil
			}
			return "NERONET-SETUP {\"gateway\":\"set\"}\n", nil
		}
		if f.owned {
			return "NERONET-SETUP {\"account\":\"in_use\"}\n", nil
		}
		return "a log line\nNERONET-SETUP {\"account\":\"set\"}\n", nil
	}
	return "", nil
}

func open(t *testing.T, dir string, e Engine) *Installer {
	t.Helper()
	i, err := Open(dir, "v1.2.3", Images{Backend: "b@sha256:1", Frontend: "f", Node: "n", Backup: "k", ACME: "a"}, e)
	if err != nil {
		t.Fatal(err)
	}
	i.wait = time.Millisecond
	return i
}

func finish(t *testing.T, i *Installer) Status {
	t.Helper()
	for range 10000 {
		if s := i.Status(); s.Phase != "working" {
			return s
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("the installation does not end")
	return Status{}
}

var (
	public = Settings{Reach: Anywhere, Address: "home.example.org"}
	me     = Account{Username: "mira", Password: password}
)

// With rootless Podman a packet leaves the computer from the port it left the container from, and the published port is
// taken there by the port forwarder: a gateway that listens on the same number inside can never open a direct path.
func TestTheGatewayListensOnAnotherPortThanThePublishedOne(t *testing.T) {
	b, err := os.ReadFile("../../docker-compose.gateway.yml")
	if err != nil {
		t.Fatal(err)
	}
	listens := regexp.MustCompile(`SOVEREIGN_NODE_WG_PORT=(\d+)`).FindStringSubmatch(string(b))
	published := regexp.MustCompile(`:\$\{NERONET_GATEWAY_PORT:-(\d+)\}:(\d+)/udp`).FindStringSubmatch(string(b))
	if listens == nil || published == nil || published[2] != listens[1] || published[1] == listens[1] {
		t.Errorf("the gateway listens on %q, published is %q", listens, published)
	}
}

func TestInstallGoesThroughAndLeavesNoPassword(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "server")
	e := &fakeEngine{early: 2}
	i := open(t, dir, e)
	if err := i.Install(context.Background(), public, me); err != nil {
		t.Fatal(err)
	}
	if s := finish(t, i); s.Phase != "ready" || s.URL != "https://home.example.org" {
		t.Fatalf("status %+v", s)
	}
	if !strings.Contains(e.stdin[0], "mira") || !strings.Contains(e.stdin[len(e.stdin)-1], "home.example.org:51820") {
		t.Errorf("handed to the server: %q", e.stdin)
	}
	for _, c := range e.calls {
		if strings.Contains(c, "pass$word") {
			t.Errorf("the password is on a command line: %s", c)
		}
	}
	err := filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		b, err := os.ReadFile(path)
		if bytes.Contains(b, []byte("pass$word")) {
			t.Errorf("the password is in %s", path)
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}

	again := open(t, dir, e)
	if s := again.Status(); s.Phase != "ready" {
		t.Errorf("opened again: %+v", s)
	}
	var p *Problem
	if err := again.Install(context.Background(), public, me); !errors.As(err, &p) || p.Code != "already_there" {
		t.Errorf("a second installation: %v", err)
	}
}

func TestAPortInUse(t *testing.T) {
	for _, c := range []struct {
		taken int
		phase string
	}{{2, "ready"}, {3, "failed"}} {
		i := open(t, t.TempDir(), &fakeEngine{taken: c.taken})
		if err := i.Install(context.Background(), public, me); err != nil {
			t.Fatal(err)
		}
		s := finish(t, i)
		if s.Phase != c.phase {
			t.Errorf("in use %d times: %+v, problem %+v", c.taken, s, s.Problem)
		}
		// What did not start goes before every attempt, the first one too: somebody may have freed the port and come back.
		var order []string
		for _, call := range i.Engine.(*fakeEngine).calls {
			if call == "rm --force" || strings.HasPrefix(call, "up --detach --no-build --wait --wait-timeout") {
				order = append(order, call[:2])
			}
		}
		if want := []string{"rm", "up", "rm", "up", "rm", "up"}; !slices.Equal(order, want) {
			t.Errorf("in use %d times: %q", c.taken, order)
		}
		if c.phase == "failed" && (s.Problem == nil || s.Problem.Code != "port_taken" || s.Problem.Detail != "443" || s.Log == "") {
			t.Errorf("the port is not named: %+v, log %q", s.Problem, s.Log)
		}
	}
	for said, port := range map[string]string{
		"failed to bind host port 0.0.0.0:443/tcp: address already in use":                     "443",
		"Bind for 0.0.0.0:80 failed: port is already allocated":                                "80",
		"Bind for :::443 failed: port is already allocated":                                    "443",
		"rootlessport listen tcp 0.0.0.0:8443: bind: address already in use":                   "8443",
		"failed to bind host port for 0.0.0.0:443:172.18.0.5:8443/tcp: address already in use": "443",
		"failed to bind host port [::]:443/tcp: address already in use":                        "443",
		"dial tcp 127.0.0.1:443: connect: connection refused":                                  "",
	} {
		if got := portTaken(said); got != port {
			t.Errorf("%q: %q", said, got)
		}
	}
}

func TestAFailedInstallationGoesOnWithTheSameSecrets(t *testing.T) {
	dir := t.TempDir()
	e := &fakeEngine{fail: "up --detach --no-build --wait"}
	i := open(t, dir, e)
	home := Settings{Reach: Home, Address: "192.168.7.20"}
	if err := i.Install(context.Background(), home, me); err != nil {
		t.Fatal(err)
	}
	s := finish(t, i)
	if s.Phase != "failed" || s.Problem.Code != "failed_start" || s.Log != "the reason" {
		t.Fatalf("status %+v, problem %+v", s, s.Problem)
	}
	before, _ := readEnv(dir)
	ca, _ := os.ReadFile(filepath.Join(dir, "certs", "ca.crt"))

	added, err := os.OpenFile(filepath.Join(dir, envFile), os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = added.WriteString("NERONET_BACKUP_INTERVAL=1h\nNERONET_PUBLIC_DOMAIN=old.example.org\n")
	_ = added.Close()

	e.fail = ""
	i = open(t, dir, e)
	if s := i.Status(); s.Phase != "new" || s.Record.Address != home.Address {
		t.Fatalf("opened again: %+v", s)
	}
	if err := i.Install(context.Background(), home, me); err != nil {
		t.Fatal(err)
	}
	if s := finish(t, i); s.Phase != "ready" {
		t.Fatalf("status %+v", s)
	}
	after, _ := readEnv(dir)
	for _, secret := range secrets {
		if before[secret.name] == "" || before[secret.name] != after[secret.name] {
			t.Errorf("%s changed", secret.name)
		}
	}
	if after["NERONET_BACKUP_INTERVAL"] != "1h" || after["NERONET_PUBLIC_DOMAIN"] != "" {
		t.Errorf("a setting that was added is gone, or one of another choice stayed: %v", after)
	}
	if now, _ := os.ReadFile(filepath.Join(dir, "certs", "ca.crt")); !bytes.Equal(ca, now) {
		t.Error("the certificate authority changed: devices that trust it would be cut off")
	}
	if runtime.GOOS != "windows" {
		if st, _ := os.Stat(filepath.Join(dir, envFile)); st.Mode().Perm() != 0o600 {
			t.Errorf(".env has mode %v", st.Mode())
		}
	}
}

func TestAMissingCertificateIsNamed(t *testing.T) {
	for log, named := range map[string]bool{
		"acme: this pass failed; next attempt in 30s": true,
		// The attempts had not begun, or one worked in the end: the server stopped for another reason.
		"":                               false,
		"acme: certificate for x from y": false,
		"acme: this pass failed\nacme: published 1 for x": false,
	} {
		e := &fakeEngine{fail: "--wait", acme: log}
		i := open(t, t.TempDir(), e)
		if err := i.Install(context.Background(), public, me); err != nil {
			t.Fatal(err)
		}
		s := finish(t, i)
		if s.Phase != "failed" || (s.Problem != nil && s.Problem.Code == "no_certificate") != named {
			t.Errorf("%q: status %+v, problem %+v", log, s, s.Problem)
		}
		if !named && !strings.Contains(s.Log, "the reason") {
			t.Errorf("the reason is not shown: %+v", s)
		}
	}
}

func TestACertificateThatIsLateIsWaitedFor(t *testing.T) {
	e := &fakeEngine{slow: make(chan struct{}), acme: "acme: this pass failed; next attempt in 30s"}
	i := open(t, t.TempDir(), e)
	if err := i.Install(context.Background(), public, me); err != nil {
		t.Fatal(err)
	}
	says := func(what string) {
		t.Helper()
		for range 2000 {
			s := i.Status()
			if s.Phase != "working" {
				t.Fatalf("it gave up: %+v", s)
			}
			if (s.Waiting != nil && s.Waiting.Code == what && s.Waiting.Detail == public.Address) || (s.Waiting == nil && what == "") {
				return
			}
			time.Sleep(time.Millisecond)
		}
		t.Fatalf("it does not say %q: %+v", what, i.Status())
	}
	says("waits_certificate")
	e.mu.Lock()
	e.acme += "\nacme: published 1 for x"
	e.mu.Unlock()
	says("")
	close(e.slow)
	if s := finish(t, i); s.Phase != "ready" || s.Waiting != nil {
		t.Errorf("%+v, %+v", s, s.Problem)
	}
}

func TestChoices(t *testing.T) {
	for _, c := range []struct {
		in   Settings
		want string
	}{
		{Settings{Reach: Anywhere, Address: " https://Home.Example.org/login "}, "home.example.org"},
		{Settings{Reach: Anywhere, Address: "home.example.org."}, "home.example.org"},
		{Settings{Reach: Home, Address: "192.168.7.20"}, "192.168.7.20"},
		{Settings{Reach: Anywhere, Address: "localhost"}, ""},
		{Settings{Reach: Anywhere, Address: "192.168.7.20"}, ""},
		{Settings{Reach: Anywhere, Address: "a.example.org\nX=1"}, ""},
		{Settings{Reach: Anywhere, Address: `a".example.org`}, ""},
		{Settings{Reach: Anywhere, Address: "home.example.org:8443"}, ""},
		{Settings{Reach: Home, Address: "home.example.org"}, ""},
		{Settings{Reach: Home, Address: "0.0.0.0"}, ""},
		{Settings{Reach: "else", Address: "home.example.org"}, ""},
	} {
		in, want := c.in, c.want
		got, err := in.Clean()
		if (err == nil) != (want != "") || (err == nil && got.Address != want) {
			t.Errorf("%q: %q, %v", in.Address, got.Address, err)
		}
	}
	for _, a := range []Account{{"a b", password}, {"mi", password}, {"mira", "short"}, {"", ""}} {
		if a.check() == nil {
			t.Errorf("taken: %+v", a)
		}
	}
}

func TestTheCertificateFollowsTheAddressAndTheClock(t *testing.T) {
	dir := t.TempDir()
	home := Settings{Reach: Home, Address: "192.168.7.20"}
	now := time.Now()
	read := func() string {
		b, err := os.ReadFile(filepath.Join(dir, "server.crt"))
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	write := func(s Settings, at time.Time) string {
		if err := writeCerts(dir, s, at); err != nil {
			t.Fatal(err)
		}
		return read()
	}
	first := write(home, now)
	if write(home, now.Add(24*time.Hour)) != first {
		t.Error("made again without a reason")
	}
	late := write(home, now.Add(500*24*time.Hour))
	if late == first {
		t.Error("not renewed before its end")
	}
	moved := Settings{Reach: Home, Address: "192.168.7.30"}
	if write(moved, now.Add(500*24*time.Hour)) == late {
		t.Error("not made for the new address")
	}
	cert, _, err := readPair(filepath.Join(dir, "server.crt"), filepath.Join(dir, "server.key"))
	if err != nil || cert.VerifyHostname("192.168.7.30") != nil || cert.VerifyHostname("frontend") != nil {
		t.Errorf("certificate: %v", err)
	}
}

func TestTheServersOwnSettingsWin(t *testing.T) {
	got := cleanEnv([]string{"PATH=/bin", "NERONET_PUBLIC_DOMAIN=x", "SOVEREIGN_ADMIN_PASS=x", "COMPOSE_FILE=x", "DOCKER_HOST=y", "compose_project_name=neronet"})
	if !slices.Equal(got, []string{"PATH=/bin", "DOCKER_HOST=y"}) {
		t.Errorf("kept %q", got)
	}
}

func TestTheGuideAnswersOnlyToItsKey(t *testing.T) {
	i := open(t, t.TempDir(), &fakeEngine{absent: &Problem{Code: "no_engine"}})
	g, err := NewGuide(i)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(g)
	defer srv.Close()
	ask := func(method, path, key, body string) (int, string) {
		req, _ := http.NewRequest(method, srv.URL+path, strings.NewReader(body))
		req.Header.Set("X-Guide-Key", key)
		req.Header.Set("Content-Type", "application/json")
		res, err := srv.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = res.Body.Close() }()
		b, _ := io.ReadAll(res.Body)
		return res.StatusCode, string(b)
	}
	if code, page := ask("GET", "/", "", ""); code != 200 || strings.Contains(page, g.key) {
		t.Errorf("the page: %d, or it holds the key", code)
	}
	for _, path := range []string{"GET /api/status", "GET /api/recovery", "POST /api/look", "POST /api/install", "POST /api/home-network"} {
		method, p, _ := strings.Cut(path, " ")
		for _, key := range []string{"", "x", g.key[1:]} {
			if code, _ := ask(method, p, key, "{}"); code != http.StatusUnauthorized {
				t.Errorf("%s with key %q: %d", path, key, code)
			}
		}
	}
	key := g.key
	if code, body := ask("GET", "/api/status", key, ""); code != 200 || !strings.Contains(body, `"new"`) {
		t.Errorf("status: %d %s", code, body)
	}
	choice, _ := json.Marshal(map[string]string{"reach": "home", "address": "127.0.0.1", "username": "mira", "password": password})
	if code, body := ask("POST", "/api/look", key, string(choice)); code != 200 || !strings.Contains(body, "no_engine") {
		t.Errorf("look: %d %s", code, body)
	}
	if code, body := ask("POST", "/api/install", key, string(choice)); code != http.StatusConflict || !strings.Contains(body, "no_engine") {
		t.Errorf("install without an engine: %d %s", code, body)
	}
	if code, _ := ask("GET", "/api/recovery", key, ""); code == 200 {
		t.Error("a recovery sheet without a server")
	}
}

// What this machine's own engine is found to be, where the caller knows: GitHub's Windows and macOS machines have an
// engine for Windows containers and none.
func TestTheEngineOfThisMachine(t *testing.T) {
	want, known := os.LookupEnv("NERONET_TEST_ENGINE_PROBLEM")
	if !known {
		t.Skip("NERONET_TEST_ENGINE_PROBLEM is not set")
	}
	var p *Problem
	if err := FindEngine(Project).Check(context.Background()); !errors.As(err, &p) || p.Code != want {
		t.Fatalf("%v, want %s", err, want)
	}
}

// Somebody installs Docker because the open guide says that it is missing, and then checks again.
func TestAnEngineInstalledMeanwhileIsFound(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the stand-in is a shell script")
	}
	if runtime.GOOS == "darwin" && (commandLine{}).program() != "" {
		t.Skip("this Mac has Docker where its installer puts it")
	}
	dir := t.TempDir()
	t.Setenv("PATH", dir)
	e := FindEngine(Project)
	code := func() string {
		var p *Problem
		if err := e.Check(context.Background()); err == nil {
			return ""
		} else if !errors.As(err, &p) {
			t.Fatal(err)
		}
		return p.Code
	}
	if got := code(); got != "no_engine" {
		t.Fatalf("without Docker: %q", got)
	}
	install := func(system string) {
		script := "#!/bin/sh\ncase \"$*\" in *Server.Os*) echo " + system + ";; compose*) echo 2.40.0;; *) echo 28.0.0;; esac\n"
		if err := os.WriteFile(filepath.Join(dir, "docker"), []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	install("linux")
	if got := code(); got != "" {
		t.Fatalf("with Docker: %q", got)
	}
	install("windows")
	if got := code(); got != "windows_containers" {
		t.Fatalf("with Windows containers: %q", got)
	}
}

func TestTheGuideHasBothLanguagesInFull(t *testing.T) {
	page := string(guidePage)
	en, it, ok := strings.Cut(page[strings.Index(page, "en: {"):], "\nit: {")
	if !ok {
		t.Fatal("the guide's texts are not where this test looks")
	}
	it, _, _ = strings.Cut(it, "\n};")
	for _, code := range []string{"no_engine", "engine_stopped", "engine_denied", "windows_containers", "no_compose", "old_compose", "bad_name", "bad_address", "name_unknown",
		"behind_router", "port_taken", "not_this_machine", "no_certificate", "waits_certificate", "bad_username", "bad_password", "busy", "already_there",
		"begun_here", "bad_sheet", "wrong_sheet", "bad_copy", "no_connection", "no_home_network", "small_queues",
		"old_not_running", "old_has_more", "old_own_files", "old_no_https", "old_unreadable", "old_odd_setting", "old_other_ports", "old_is_newer",
		"old_came_back", "old_no_systemd", "old_podman_restart", "old_not_back", "no_room_back", "old_gone", "old_not_ready", "old_not_up", "name_in_use", "copies_left", "old_unsettled", "install_begun", "no_room",
		"update_no_fit", "update_lost", "update_check", "update_pages", "update_ended", "update_open", "update_cut", "access_closed", "old_copy_kept",
		"older_program", "old_used_too", "still_open", "update_first", "not_newer", "not_owner_key", "no_signed_list", "signed_with_another", "sign_again"} {
		if !strings.Contains(en, code+":[") || !strings.Contains(it, code+":[") {
			t.Errorf("%s has no words", code)
		}
	}
	for task, steps := range Steps {
		if !strings.Contains(page, task+`: ["`+strings.Join(steps, `","`)+`"]`) {
			t.Errorf("the page shows other steps for %s", task)
		}
		for _, step := range steps {
			if !strings.Contains(en, step+":\"") || !strings.Contains(it, step+":\"") {
				t.Errorf("the step %s has no words", step)
			}
		}
	}
}

// at gives the place of the first command that holds text, or -1.
func (f *fakeEngine) at(text string) int {
	return slices.IndexFunc(f.calls, func(c string) bool { return strings.Contains(c, text) })
}

func code(err error) string {
	var p *Problem
	if errors.As(err, &p) {
		return p.Code
	}
	return ""
}

func ready(t *testing.T, dir string) {
	t.Helper()
	i := open(t, dir, &fakeEngine{})
	if err := i.Install(context.Background(), public, me); err != nil {
		t.Fatal(err)
	}
	if s := finish(t, i); s.Phase != "ready" {
		t.Fatalf("status %+v", s)
	}
}

func TestAServerMovesToAnotherMachine(t *testing.T) {
	old, dir := t.TempDir(), t.TempDir()
	ready(t, old)
	from := open(t, old, &fakeEngine{})
	var saved bytes.Buffer
	if err := from.WriteCopy(context.Background(), &saved); err != nil || saved.String() != "encrypted" {
		t.Fatalf("copy %q, %v", saved.String(), err)
	}
	sheet, err := from.Recovery()
	if err != nil {
		t.Fatal(err)
	}

	// Something was begun on the new machine, with other secrets.
	broken := open(t, dir, &fakeEngine{fail: "--wait"})
	if err := broken.Install(context.Background(), public, me); err != nil {
		t.Fatal(err)
	}
	finish(t, broken)

	e := &fakeEngine{}
	i := open(t, dir, e)
	if got := code(i.Restore(context.Background(), public, string(sheet), true)); got != "bad_copy" {
		t.Errorf("without a copy: %q", got)
	}
	if got := code(i.TakeCopy(strings.NewReader(""))); got != "bad_copy" {
		t.Errorf("an empty copy: %q", got)
	}
	if err := i.TakeCopy(&saved); err != nil {
		t.Fatal(err)
	}
	if got := code(i.Restore(context.Background(), public, strings.Replace(string(sheet), "RESTIC_PASSWORD=", "RESTIC_PASSWORD=$(x)", 1), true)); got != "bad_sheet" {
		t.Errorf("a sheet with something else in it: %q", got)
	}
	if got := code(i.Restore(context.Background(), public, string(sheet), false)); got != "begun_here" || len(e.calls) != 0 {
		t.Errorf("what is there goes without a yes: %q, %q", got, e.calls)
	}
	if err := i.Restore(context.Background(), public, string(sheet), true); err != nil {
		t.Fatal(err)
	}
	s := finish(t, i)
	if s.Phase != "ready" {
		t.Fatalf("status %+v, problem %+v", s, s.Problem)
	}
	if s.Note == nil || *s.Note != (Problem{Code: "restored", Detail: "2026-12-23T02:50:32Z"}) || s.Log != "the file server NAS" {
		t.Errorf("nobody says what is open again: %+v, %q", s.Note, s.Log)
	}
	for _, secret := range secrets {
		a, _ := readEnv(old)
		b, _ := readEnv(dir)
		if a[secret.name] != b[secret.name] {
			t.Errorf("%s is not the old server's", secret.name)
		}
	}
	order := []int{e.at("volume rm " + Project + "_postgres_data"), e.at("tar -C /repo -xf"), e.at("restore-db --close --replace --set 20261223T025032Z"), e.at("restore-gateway"), e.at("verify-db"), e.at("settle-db"), e.at("up --detach --no-build --wait --wait-timeout")}
	if order[0] < 0 || !slices.IsSorted(order) {
		t.Errorf("order %v of %q", order, e.calls)
	}
	if e.at("first-setup.js") >= 0 && strings.Contains(strings.Join(e.stdin, ""), "username") {
		t.Error("the account of the backup was changed")
	}
	if _, err := os.Stat(filepath.Join(dir, copyFile)); !errors.Is(err, os.ErrNotExist) {
		t.Error("the copy was left behind")
	}
}

// A server that a cut left half restored starts closed, and a new one in its place would never open.
func TestHalfARestoreIsNotInstalledOver(t *testing.T) {
	dir := t.TempDir()
	broken := open(t, dir, &fakeEngine{fail: "--wait"})
	if err := broken.Install(context.Background(), public, me); err != nil {
		t.Fatal(err)
	}
	finish(t, broken)
	if broken.Engine.(*fakeEngine).at("restoring") >= 0 {
		t.Error("a computer with nothing on it was asked about a restore")
	}
	e := &fakeEngine{fail: "grep -qx restoring"}
	i := open(t, dir, e)
	if err := i.Install(context.Background(), public, me); err != nil {
		t.Fatal(err)
	}
	if s := finish(t, i); s.Phase != "failed" || s.Step != "start" || s.Log != "the reason" || e.at("up --detach") >= 0 {
		t.Errorf("status %+v after %q", s, e.calls)
	}
}

// Everything a server owns in the engine has one name, whatever the folder.
func TestAServerInAnotherFolderIsLeftAlone(t *testing.T) {
	there, gone := t.TempDir(), t.TempDir()
	ready(t, there)
	sheet, err := open(t, there, &fakeEngine{}).Recovery()
	if err != nil {
		t.Fatal(err)
	}
	for want, folders := range map[string][]string{"server_elsewhere": {gone, there}, "server_left": {}} {
		e := &fakeEngine{there: folders}
		i := open(t, t.TempDir(), e)
		if err := i.TakeCopy(strings.NewReader("copy")); err != nil {
			t.Fatal(err)
		}
		for _, replace := range []bool{false, true} {
			if got := code(i.Restore(context.Background(), public, string(sheet), replace)); got != want {
				t.Errorf("bringing a server here: %q, want %q", got, want)
			}
		}
		if got := code(i.Install(context.Background(), public, me)); got != want {
			t.Errorf("installing: %q, want %q", got, want)
		}
		found, err := i.Look(context.Background(), public)
		if err != nil || len(found) != 1 || found[0].Code != want || !found[0].Stops {
			t.Errorf("looking: %+v, %v", found, err)
		}
		if len(e.calls) != 0 || i.Status().Phase != "new" {
			t.Errorf("something was done: %q, %+v", e.calls, i.Status())
		}
	}

	// What was begun in this folder is this folder's, also after the folder was moved.
	broken := open(t, t.TempDir(), &fakeEngine{fail: "--wait"})
	if err := broken.Install(context.Background(), public, me); err != nil {
		t.Fatal(err)
	}
	finish(t, broken)
	again := open(t, broken.Dir, &fakeEngine{there: []string{gone, broken.Dir}})
	if err := again.Install(context.Background(), public, me); err != nil {
		t.Fatal(err)
	}
	if s := finish(t, again); s.Phase != "ready" {
		t.Errorf("%+v, %+v", s, s.Problem)
	}
}

func TestOnlyANewerProgramOffersAnUpdate(t *testing.T) {
	dir := t.TempDir()
	ready(t, dir)
	newer := func(version string, e *fakeEngine) *Installer {
		i, err := Open(dir, version, Images{Backend: "b@sha256:2"}, e)
		if err != nil {
			t.Fatal(err)
		}
		return i
	}
	for _, v := range []string{"v1.2.3", "v1.2.2"} {
		i := newer(v, &fakeEngine{})
		if got := code(i.Update(context.Background(), false)); got != "not_newer" || i.Status().Update {
			t.Errorf("%s over v1.2.3: %q", v, got)
		}
	}
	if !newer("v1.3.0", &fakeEngine{}).Status().Update {
		t.Error("the update is not offered")
	}
}

func TestTheProgramIsReplacedOnlyByASignedOne(t *testing.T) {
	key, err := sigbundle.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	name := "neronet-server-v1.3.0-" + runtime.GOOS + "-" + runtime.GOARCH
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	built, self := filepath.Join(t.TempDir(), name), filepath.Join(t.TempDir(), "neronet-server")
	for path, body := range map[string]string{built: "new", self: "old"} {
		if err := os.WriteFile(path, []byte(body), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	list, err := release.Sign(key, "v1.3.0", strings.Repeat("a", 40), time.Now(), []string{built})
	if err != nil {
		t.Fatal(err)
	}
	file := "bad"
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, release.ManifestName) {
			_, _ = w.Write(list)
			return
		}
		_, _ = io.WriteString(w, file)
	}))
	defer srv.Close()
	from := release.Source{Page: srv.URL, Client: srv.Client(), Trusted: []sigbundle.Signer{key.Signer("owner")}}
	m, err := from.Newer(context.Background(), "v1.2.3")
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct{ served, want string }{{"bad", "old"}, {"new", "new"}} {
		file = c.served
		_, err := replaceAt(context.Background(), from, m, self)
		if got, _ := os.ReadFile(self); string(got) != c.want || (err == nil) != (c.want == "new") {
			t.Errorf("served %q: the program is %q, %v", c.served, got, err)
		}
	}
	if left, _ := os.ReadDir(filepath.Dir(self)); len(left) != 2 {
		t.Errorf("left behind: %v", left)
	}
}

func TestTheLinkToACopyOpensOnce(t *testing.T) {
	dir := t.TempDir()
	ready(t, dir)
	g, err := NewGuide(open(t, dir, &fakeEngine{}))
	if err != nil {
		t.Fatal(err)
	}
	get := func(path string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		g.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		return w
	}
	if w := get("/copy/"); w.Code != http.StatusUnauthorized {
		t.Errorf("without a ticket: %d", w.Code)
	}
	req := httptest.NewRequest("POST", "/api/ticket", nil)
	req.Header.Set("X-Guide-Key", g.key)
	w := httptest.NewRecorder()
	g.ServeHTTP(w, req)
	var a struct{ Path string }
	if err := json.Unmarshal(w.Body.Bytes(), &a); err != nil {
		t.Fatal(err)
	}
	if w := get(a.Path); w.Code != 200 || w.Body.String() != "encrypted" {
		t.Errorf("the copy: %d %q", w.Code, w.Body)
	}
	if w := get(a.Path); w.Code != http.StatusUnauthorized {
		t.Errorf("a second time: %d", w.Code)
	}
}

func TestAPasswordTheServerWouldRefuseIsRefusedAtOnce(t *testing.T) {
	for password, ok := range map[string]bool{
		strings.Repeat("a", 11): false, strings.Repeat("a", 12): true,
		strings.Repeat("a", 72): true, strings.Repeat("a", 73): false, strings.Repeat("è", 37): false,
	} {
		if err := (Account{Username: "mira", Password: password}).check(); (err == nil) != ok {
			t.Errorf("%d bytes: %v", len(password), err)
		}
	}
}

func TestTheHomeNetworkIsOpenedAndClosed(t *testing.T) {
	dir := t.TempDir()
	if got := code(open(t, dir, &fakeEngine{}).SetHomeNetwork(context.Background(), false, false, nil)); got != "no_server" {
		t.Errorf("without a server: %q", got)
	}
	ready(t, dir)
	e := &fakeEngine{}
	i := open(t, dir, e)
	before, _ := readEnv(dir)
	if s := i.HomeNetwork(); s.Open != "" || s.Whole {
		t.Fatalf("open from the start: %+v", s)
	}
	turn := func(on, whole bool) (HomeState, map[string]string) {
		t.Helper()
		if err := i.SetHomeNetwork(context.Background(), on, whole, []uint16{2283, 80}); err != nil {
			t.Fatal(err)
		}
		if s := finish(t, i); s.Phase != "ready" {
			t.Fatalf("status %+v", s)
		}
		env, _ := readEnv(dir)
		return i.HomeNetwork(), env
	}
	if s := i.HomeNetwork(); s.Network == "" {
		if got := code(i.SetHomeNetwork(context.Background(), true, false, nil)); got != "no_home_network" {
			t.Errorf("on a machine in no home network: %q", got)
		}
	} else {
		now, env := turn(true, false)
		if now.Open != s.Network || now.Whole || env["POSTGRES_PASSWORD"] != before["POSTGRES_PASSWORD"] || e.at("up --detach --no-build --no-deps gateway waker") < 0 {
			t.Errorf("opened %+v for %q, commands %q", now, s.Network, e.calls)
		}
		// This computer stays closed, but for the programs that were named.
		if now.Moved || !slices.Equal(now.Programs, []uint16{2283, 80}) || !strings.Contains(","+env[lanOwn]+",", ","+HomeAddress()+",") ||
			!strings.Contains(","+env[lanPrograms]+",", ","+HomeAddress()+":2283,") {
			t.Errorf("own addresses %q, programs %q: %+v", env[lanOwn], env[lanPrograms], now)
		}
		if got := code(i.SetHomeNetwork(context.Background(), true, false, []uint16{0})); got != "bad_request" {
			t.Errorf("port 0: %q", got)
		}
		if s.WholeFits {
			now, env = turn(true, true)
			if now.Open != s.Network || !now.Whole || now.Moved || !strings.Contains(","+env[lanExcept]+",", ","+HomeAddress()+",") {
				t.Errorf("whole: %+v, kept out %q", now, env[lanExcept])
			}
		}
	}
	// This computer got another address: the page says so instead of leaving it open.
	rec := i.Status().Record
	if err := writeEnv(dir, rec.Settings, map[string]string{lanSetting: "0.0.0.0/0", lanWhole: "true", lanOwn: ""}); err != nil {
		t.Fatal(err)
	}
	if s := i.HomeNetwork(); !s.Whole || s.Moved != (len(ownAddresses("0.0.0.0/0", homenet.Interfaces())) > 0) {
		t.Errorf("after a move: %+v", s)
	}
	if now, env := turn(false, false); now.Open != "" || now.Whole || env[lanWhole] != "" || env[lanExcept] != "" || env[lanOwn] != "" || env[lanPrograms] != "" || len(now.Programs) != 0 {
		t.Errorf("still open: %+v", now)
	}
	if s := i.Status().Record.Settings; s.Waker || slices.Contains(composeFiles(s), "docker-compose.gateway-wake.yml") {
		t.Errorf("what wakes computers is still there: %+v", s)
	}
	older, err := Open(dir, "v1.3.0", Images{}, e)
	if err != nil {
		t.Fatal(err)
	}
	if got := code(older.SetHomeNetwork(context.Background(), true, true, nil)); got != "update_first" {
		t.Errorf("before the update: %q", got)
	}
}

func TestTheDoorComesWithTheHomeNetwork(t *testing.T) {
	dir := t.TempDir()
	if got := code(open(t, dir, &fakeEngine{}).SetDoor(context.Background(), true)); got != "no_server" {
		t.Errorf("without a server: %q", got)
	}
	// An installation cannot begin with it.
	i := open(t, dir, &fakeEngine{})
	with := public
	with.Door = true
	if err := i.Install(context.Background(), with, me); err != nil {
		t.Fatal(err)
	}
	if s := finish(t, i); s.Phase != "ready" || s.Record.Door {
		t.Fatalf("status %+v", s)
	}
	e := &fakeEngine{}
	i = open(t, dir, e)
	if got := code(i.SetDoor(context.Background(), true)); got != "no_home_network" {
		t.Errorf("while the home network is off: %q", got)
	}
	home := map[string]string{lanSetting: "192.168.7.0/24", lanOwn: "192.168.7.10"}
	if err := writeEnv(dir, i.Status().Record.Settings, home); err != nil {
		t.Fatal(err)
	}
	doorFile := "docker-compose.gateway-door.yml"
	turn := func(do func() error, on bool) {
		t.Helper()
		e.calls = nil
		if err := do(); err != nil {
			t.Fatal(err)
		}
		s := finish(t, i)
		rec, err := loadRecord(dir)
		if err != nil || s.Phase != "ready" || s.Record.Door != on || !rec.Ready || rec.Door != on || slices.Contains(composeFiles(rec.Settings), doorFile) != on {
			t.Fatalf("status %+v, on disk %+v, %v", s, rec, err)
		}
		text, _ := os.ReadFile(filepath.Join(dir, overlay))
		if strings.Contains(string(text), "\n  door:\n    image: \"n\"\n") != on {
			t.Errorf("the image of the door: %s", text)
		}
	}
	turn(func() error { return i.SetDoor(context.Background(), true) }, true)
	if e.at("up --detach --no-build --no-deps gateway door") < 0 {
		t.Errorf("commands %q", e.calls)
	}
	// Before an update nothing else is changed, and another run of the program keeps it.
	i, err := Open(dir, "v1.2.4", Images{Backend: "b", Frontend: "f", Node: "n", Backup: "k", ACME: "a"}, e)
	if err != nil {
		t.Fatal(err)
	}
	i.wait = time.Millisecond
	if got := code(i.SetDoor(context.Background(), false)); got != "update_first" {
		t.Errorf("before the update: %q", got)
	}
	i = open(t, dir, e)
	turn(func() error { return i.SetDoor(context.Background(), false) }, false)
	if off := e.at("rm --stop --force door"); off < 0 || off > e.at("up --detach --no-build --no-deps gateway") || e.at("--volumes") >= 0 {
		t.Errorf("commands %q", e.calls)
	}
	turn(func() error { return i.SetDoor(context.Background(), true) }, true)
	// It has nothing to open without the home network.
	turn(func() error { return i.SetHomeNetwork(context.Background(), false, false, nil) }, false)
	if e.at("rm --stop --force door") < 0 {
		t.Errorf("commands %q", e.calls)
	}
}

func TestTheWaysInAndOutAreButtons(t *testing.T) {
	ctx, dir := context.Background(), t.TempDir()
	if got := code(open(t, dir, &fakeEngine{}).SetExit(ctx, true)); got != "no_server" {
		t.Errorf("without a server: %q", got)
	}
	with := public
	with.Strict = true
	i := open(t, dir, &fakeEngine{})
	if err := i.Install(ctx, with, me); err != nil {
		t.Fatal(err)
	}
	if s := finish(t, i); s.Phase != "ready" || s.Record.Strict {
		t.Fatalf("an installation cannot begin with it: %+v", s)
	}
	e := &fakeEngine{}
	i = open(t, dir, e)
	turn := func(do func() error, want string, exit, strict bool) {
		t.Helper()
		e.calls, e.stdin = nil, nil
		if err := do(); err != nil {
			t.Fatal(err)
		}
		if s, w := finish(t, i), i.Ways(); s.Phase != "ready" || w != (WaysState{Exit: exit, Strict: strict, Port: awgPort, Can: true}) {
			t.Fatalf("status %+v, ways %+v", s, w)
		}
		if len(e.stdin) != 1 || e.stdin[0] != want {
			t.Errorf("the server was told %q, not %q", e.stdin, want)
		}
	}
	written := func(want bool) {
		t.Helper()
		text, _ := os.ReadFile(filepath.Join(dir, overlay))
		rec, err := loadRecord(dir)
		if err != nil {
			t.Fatal(err)
		}
		files := composeFiles(rec.Settings)
		if slices.Contains(files, awgFile) != want || slices.Contains(files, wssFile) != want ||
			strings.Contains(string(text), "wstunnel:\n    ports: !reset []") != want || strings.Contains(string(text), `NERONET_WSS_ROUTE: "on"`) != want {
			t.Errorf("files %q with\n%s", files, text)
		}
	}
	turn(func() error { return i.SetExit(ctx, true) }, `{"exit":{"node_id":"pk_0123","on":true}}`, true, false)
	if e.at("up --detach --no-build --no-deps gateway") < 0 {
		t.Errorf("commands %q", e.calls)
	}
	turn(func() error { return i.SetStrict(ctx, true) }, `{"strict":true}`, true, true)
	written(true)
	turn(func() error { return i.SetExit(ctx, false) }, `{"exit":{"node_id":"pk_0123","on":false}}`, false, true)
	written(true)
	turn(func() error { return i.SetStrict(ctx, false) }, `{"strict":false}`, false, false)
	written(false)
	if off := e.at("rm --stop --force wstunnel"); off < 0 || off > e.at("up --detach") || e.at("--volumes") >= 0 {
		t.Errorf("commands %q", e.calls)
	}
	// What cannot be downloaded leaves the server as it was.
	e.fail = "pull"
	if err := i.SetStrict(ctx, true); err != nil {
		t.Fatal(err)
	}
	if s := finish(t, i); s.Phase != "failed" || i.Ways().Strict {
		t.Fatalf("status %+v", s)
	}
	written(false)
	// A port that is taken is told, and the ways can be closed again.
	e.fail = "up --detach"
	if err := i.SetStrict(ctx, true); err != nil {
		t.Fatal(err)
	}
	if s := finish(t, i); s.Phase != "failed" || !i.Ways().Strict {
		t.Fatalf("status %+v", s)
	}
	e.fail = ""
	turn(func() error { return i.SetStrict(ctx, false) }, `{"strict":false}`, false, false)
}

func TestTheGatewayObeysAListOnlyWhenItWouldShutNobodyOut(t *testing.T) {
	ctx, dir := context.Background(), t.TempDir()
	ready(t, dir)
	mine, _ := sigbundle.GenerateKey()
	other, _ := sigbundle.GenerateKey()
	half := func(k *sigbundle.PrivateKey) string { b, _ := json.Marshal(k.Signer("owner")); return string(b) }
	list, err := membership.Sign(mine, &membership.List{Organization: "org-default", Serial: 1})
	if err != nil {
		t.Fatal(err)
	}
	says := func(bundle string, waiting ...string) string {
		b, _ := json.Marshal(map[string]any{"bundle": bundle, "waiting": waiting})
		return string(b)
	}
	e := &fakeEngine{}
	i := open(t, dir, e)
	for _, c := range []struct{ key, answer, want string }{
		{"{}", says(string(list)), "not_owner_key"},
		{half(mine), says(""), "no_signed_list"},
		{half(other), says(string(list)), "signed_with_another"},
		{half(mine), says(string(list), "Tablet"), "sign_again"},
	} {
		e.signed = c.answer
		if got := code(i.SetSigned(ctx, true, c.key)); got != c.want || i.Ways().Signed || i.Status().Phase != "ready" {
			t.Errorf("%q, not %q", got, c.want)
		}
	}
	const file = "docker-compose.gateway-signed.yml"
	turn := func(on bool) {
		t.Helper()
		if err := i.SetSigned(ctx, on, half(mine)); err != nil {
			t.Fatal(err)
		}
		if s := finish(t, i); s.Phase != "ready" || i.Ways().Signed != on || slices.Contains(composeFiles(s.Record.Settings), file) != on {
			t.Fatalf("status %+v", s)
		}
	}
	e.signed = says(string(list))
	turn(true)
	if b, _ := os.ReadFile(filepath.Join(dir, ownerKeyFile)); string(b) != half(mine) {
		t.Error("the gateway gets another key")
	}
	turn(false)
}

func TestAServerForTheHomeOpensNoWayIn(t *testing.T) {
	ctx, dir := context.Background(), t.TempDir()
	i := open(t, dir, &fakeEngine{})
	if err := i.Install(ctx, Settings{Reach: Home, Address: "192.168.7.20"}, me); err != nil {
		t.Fatal(err)
	}
	finish(t, i)
	if got := code(i.SetStrict(ctx, true)); got != "bad_choice" || i.Ways().Can {
		t.Errorf("%q, %+v", got, i.Ways())
	}
}

// Whoever had set these ways up by hand, with a proxy of their own in front, keeps them as they are.
func TestAServerTakenOverKeepsItsWays(t *testing.T) {
	kept := Settings{Reach: Kept, Kept: []string{awgFile, wssFile}}
	if kept.ownRoute() || !kept.strict() {
		t.Errorf("own route %v, strict %v", kept.ownRoute(), kept.strict())
	}
	kept.Strict = true
	if files := composeFiles(kept); kept.ownRoute() || len(files) != len(slices.Compact(slices.Sorted(slices.Values(files)))) {
		t.Errorf("own route %v, files %q", kept.ownRoute(), files)
	}
}

func TestThisComputersAddressesStayClosed(t *testing.T) {
	mine := []netip.Prefix{netip.MustParsePrefix("192.168.7.20/24"), netip.MustParsePrefix("172.17.0.1/16"), netip.MustParsePrefix("203.0.113.9/24"), netip.MustParsePrefix("127.0.0.1/8"), netip.MustParsePrefix("fd00::1/64")}
	if got := strings.Join(ownAddresses("192.168.7.0/24", mine), ","); got != "192.168.7.20" {
		t.Errorf("kept out: %s", got)
	}
}

// Whoever installs again after somebody has signed in types a password that is not used, and must hear it.
func TestAnAccountThatIsInUseIsNamed(t *testing.T) {
	i := open(t, t.TempDir(), &fakeEngine{owned: true})
	if err := i.Install(context.Background(), Settings{Reach: Home, Address: "192.168.7.20"}, me); err != nil {
		t.Fatal(err)
	}
	if s := finish(t, i); s.Phase != "ready" || s.Note == nil || s.Note.Code != "account_kept" {
		t.Errorf("status %+v, note %+v", s, s.Note)
	}
}
