package serversetup

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

const password = `a long "pass$word"`

// fakeEngine answers as Compose would. fail names the command that goes wrong.
type fakeEngine struct {
	calls  []string
	stdin  []string
	fail   string
	absent error
	early  int // how often the gateway has not enrolled yet
}

func (f *fakeEngine) Check(context.Context) error { return f.absent }

func (f *fakeEngine) Compose(_ context.Context, dir string, files []string, stdin string, args ...string) (string, error) {
	line := strings.Join(args, " ")
	f.calls = append(f.calls, line)
	for _, name := range append(slices.Clone(files), envFile) {
		if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
			return "", err
		}
	}
	if f.fail != "" && strings.Contains(line, f.fail) {
		return "the reason", errors.New("exit status 1")
	}
	switch {
	case strings.HasPrefix(line, "logs") && strings.HasSuffix(line, "gateway"):
		return "x Node ID: pk_0123\n", nil
	case strings.HasPrefix(line, "exec"):
		f.stdin = append(f.stdin, stdin)
		if strings.Contains(stdin, "gateway") {
			if f.early > 0 {
				f.early--
				return "NERONET-SETUP {\"gateway\":\"waiting\"}\n", nil
			}
			return "NERONET-SETUP {\"gateway\":\"set\"}\n", nil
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
	for range 2000 {
		if s := i.Status(); s.Phase != "working" {
			return s
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("the installation does not end")
	return Status{}
}

var (
	public = Settings{Reach: Anywhere, Address: "home.example.org"}
	me     = Account{Username: "mira", Password: password}
)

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

func TestAFailedInstallationGoesOnWithTheSameSecrets(t *testing.T) {
	dir := t.TempDir()
	e := &fakeEngine{fail: "up --detach --no-build --wait"}
	i := open(t, dir, e)
	home := Settings{Reach: Home, Address: "192.168.1.20"}
	if err := i.Install(context.Background(), home, me); err != nil {
		t.Fatal(err)
	}
	s := finish(t, i)
	if s.Phase != "failed" || s.Problem.Code != "failed_start" || s.Log != "the reason" {
		t.Fatalf("status %+v, problem %+v", s, s.Problem)
	}
	before, _ := readEnv(dir)
	ca, _ := os.ReadFile(filepath.Join(dir, "certs", "ca.crt"))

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
	e := &fakeEngine{fail: "--wait"}
	i := open(t, t.TempDir(), e)
	if err := i.Install(context.Background(), public, me); err != nil {
		t.Fatal(err)
	}
	if s := finish(t, i); s.Problem == nil || s.Problem.Code != "no_certificate" {
		t.Errorf("status %+v, problem %+v", s, s.Problem)
	}
}

func TestChoices(t *testing.T) {
	for in, want := range map[Settings]string{
		{Anywhere, " https://Home.Example.org/login "}: "home.example.org",
		{Anywhere, "home.example.org."}:                "home.example.org",
		{Home, "192.168.1.20"}:                         "192.168.1.20",
		{Anywhere, "localhost"}:                        "",
		{Anywhere, "192.168.1.20"}:                     "",
		{Anywhere, "a.example.org\nX=1"}:               "",
		{Anywhere, `a".example.org`}:                   "",
		{Anywhere, "home.example.org:8443"}:            "",
		{Home, "home.example.org"}:                     "",
		{Home, "0.0.0.0"}:                              "",
		{"else", "home.example.org"}:                   "",
	} {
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
	home := Settings{Reach: Home, Address: "192.168.1.20"}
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
	late := write(home, now.Add(380*24*time.Hour))
	if late == first {
		t.Error("not renewed before its end")
	}
	moved := Settings{Reach: Home, Address: "192.168.1.30"}
	if write(moved, now.Add(380*24*time.Hour)) == late {
		t.Error("not made for the new address")
	}
	cert, _, err := readPair(filepath.Join(dir, "server.crt"), filepath.Join(dir, "server.key"))
	if err != nil || cert.VerifyHostname("192.168.1.30") != nil || cert.VerifyHostname("frontend") != nil {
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
	for _, path := range []string{"GET /api/status", "GET /api/recovery", "POST /api/look", "POST /api/install"} {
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

func TestTheGuideHasBothLanguagesInFull(t *testing.T) {
	page := string(guidePage)
	en, it, ok := strings.Cut(page[strings.Index(page, "en: {"):], "\nit: {")
	if !ok {
		t.Fatal("the guide's texts are not where this test looks")
	}
	it, _, _ = strings.Cut(it, "\n};")
	for _, code := range []string{"no_engine", "engine_stopped", "engine_denied", "no_compose", "old_compose", "bad_name", "bad_address", "name_unknown",
		"behind_router", "port_taken", "not_this_machine", "no_certificate", "bad_username", "bad_password", "busy", "already_there"} {
		if !strings.Contains(en, code+":[") || !strings.Contains(it, code+":[") {
			t.Errorf("%s has no words", code)
		}
	}
	for _, step := range Steps {
		if !strings.Contains(en, step+":\"") || !strings.Contains(it, step+":\"") {
			t.Errorf("the step %s has no words", step)
		}
	}
}
