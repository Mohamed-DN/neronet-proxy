//go:build engine

package serversetup

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/internal/durable"
)

var ctx = context.Background()

// These tests start real containers under names of their own, from images built from this commit
// (ghcr.io/mohamed-dn/...:$NERONET_TEST_VERSION, see the server-setup job in ci.yml), and remove them.
func realImages(t *testing.T) Images {
	version := os.Getenv("NERONET_TEST_VERSION")
	if version == "" {
		t.Fatal("set NERONET_TEST_VERSION to the tag of the images")
	}
	image := func(name string) string { return "ghcr.io/mohamed-dn/" + name + ":" + version }
	return Images{Backend: image("neronet-backend"), Frontend: image("neronet-frontend"), Node: image("sovereign-node"), Backup: image("neronet-backup"), ACME: image("neronet-acme")}
}

func realAt(t *testing.T, version, dir, project string, images Images) *Installer {
	e := FindEngine(project)
	if err := e.Check(ctx); err != nil {
		t.Fatal(err)
	}
	i, err := Open(dir, version, images, e)
	if err != nil {
		t.Fatal(err)
	}
	return i
}

func settle(t *testing.T, what string, i *Installer, s Settings, err error) {
	t.Helper()
	began := time.Now()
	for err == nil && i.Status().Phase == "working" {
		time.Sleep(200 * time.Millisecond)
	}
	if now := i.Status(); err != nil || now.Phase != "ready" {
		logs, _ := i.compose(ctx, s, "logs", "--tail", "60")
		there, _ := i.compose(ctx, s, "ps", "--all")
		t.Fatalf("%s: %v, %+v, %+v\n%s\n%s\n%s", what, err, now, now.Problem, now.Log, there, logs)
	}
	t.Logf("%s took %s", what, time.Since(began).Round(time.Second))
}

// remove takes everything of one test away, under both names that updates use in turn.
func remove(t *testing.T, i *Installer, _ Settings) {
	do := func(args ...string) string {
		out, err := i.engine(ctx, args...)
		if err != nil {
			t.Errorf("%v: %v %s", args, err, out)
		}
		return out
	}
	base := i.Engine.Project()
	if err := i.removeLabelled(ctx, forgetting+"="+base); err != nil {
		t.Error(err)
	}
	for _, project := range []string{base, base + secondly} {
		of := "label=" + projectLabel + "=" + project
		if ids := strings.Fields(do("ps", "--all", "--quiet", "--filter", of)); len(ids) > 0 {
			do(append([]string{"rm", "--force", "--volumes"}, ids...)...)
		}
		if ids := strings.Fields(do("network", "ls", "--quiet", "--filter", of)); len(ids) > 0 {
			do(append([]string{"network", "rm"}, ids...)...)
		}
	}
	names := strings.Fields(do("volume", "ls", "--quiet"))
	names = slices.DeleteFunc(names, func(name string) bool {
		return !strings.HasPrefix(name, base+"_") && !strings.HasPrefix(name, base+secondly+"_")
	})
	if len(names) > 0 {
		do(append([]string{"volume", "rm"}, names...)...)
	}
}

// signIn uses the first account, over TLS that is checked against one certificate authority.
func signIn(t *testing.T, url, ca string, dial func(context.Context, string, string) (net.Conn, error)) {
	t.Helper()
	pem, err := os.ReadFile(ca)
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	roots.AppendCertsFromPEM(pem)
	client := http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: roots}, DialContext: dial}, Timeout: 20 * time.Second}
	body, _ := json.Marshal(me)
	res, err := client.Post(url+"/api/auth/login", "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	if b, _ := io.ReadAll(res.Body); res.StatusCode != http.StatusOK || !strings.Contains(string(b), "mfa_setup_required") {
		t.Fatalf("signing in: %d %s", res.StatusCode, b)
	}
}

func gatewayOf(t *testing.T, i *Installer, s Settings) string {
	t.Helper()
	out, err := i.compose(ctx, s, "exec", "--no-TTY", "postgres", "psql", "-U", "neronet", "-d", "neronet_db", "-Atc",
		"SELECT id FROM nodes WHERE is_default_profile_gateway AND admission_hold IS NULL")
	if err != nil || strings.TrimSpace(out) == "" {
		t.Fatalf("no gateway for phones: %q, %v", out, err)
	}
	return strings.TrimSpace(out)
}

func TestEngineHomeServer(t *testing.T) {
	images := realImages(t)
	home := Settings{Reach: Home, Address: HomeAddress()}
	oldDir, newDir := t.TempDir(), t.TempDir()
	ca := func(dir string) string { return filepath.Join(dir, "certs", "ca.crt") }

	first := realAt(t, "v1.0.0", oldDir, "neronet-server-test-a", images)
	defer remove(t, first, home)
	settle(t, "the installation", first, home, first.Install(ctx, home, me))
	signIn(t, home.URL(), ca(oldDir), nil)
	id := gatewayOf(t, first, home)

	newer := realAt(t, "v1.0.1", oldDir, "neronet-server-test-a", images)
	settle(t, "the update", newer, home, newer.Update(ctx, false))
	signIn(t, home.URL(), ca(oldDir), nil)

	settle(t, "the home network", newer, home, newer.SetHomeNetwork(ctx, true, false, nil))
	settle(t, "the door", newer, home, newer.SetDoor(ctx, true))
	with := newer.Status().Record.Settings
	// It stops at once when it cannot read what it was given.
	for range 5 {
		time.Sleep(time.Second)
		out, err := newer.compose(ctx, with, "ps", "--services", "--status", "running")
		if err != nil || !slices.Contains(strings.Fields(out), "door") || !slices.Contains(strings.Fields(out), "gateway") {
			t.Fatalf("running with the door: %q, %v", out, err)
		}
	}
	settle(t, "no door", newer, home, newer.SetDoor(ctx, false))
	if out, err := newer.compose(ctx, with, "ps", "--all", "--services"); err != nil || slices.Contains(strings.Fields(out), "door") {
		t.Fatalf("after the door was taken away: %q, %v", out, err)
	}

	settle(t, "the backup", newer, home, newer.Copy(ctx))
	saved, err := os.Create(filepath.Join(t.TempDir(), "copy.tar"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = saved.Close() }()
	if err := newer.WriteCopy(ctx, saved); err != nil {
		t.Fatal(err)
	}
	if _, err := saved.Seek(0, io.SeekStart); err != nil {
		t.Fatal(err)
	}
	sheet, err := newer.Recovery()
	if err != nil {
		t.Fatal(err)
	}
	// The same engine from another folder: neither a new server nor the backup may touch the one there is.
	other := realAt(t, "v1.0.1", t.TempDir(), "neronet-server-test-a", images)
	if err := other.TakeCopy(strings.NewReader("anything")); err != nil {
		t.Fatal(err)
	}
	for _, err := range []error{other.Install(ctx, home, me), other.Restore(ctx, home, string(sheet), true)} {
		if p, ok := err.(*Problem); !ok || p.Code != "server_elsewhere" || p.Detail != oldDir {
			t.Fatalf("from another folder: %v", err)
		}
	}
	if now := gatewayOf(t, newer, home); now != id {
		t.Fatalf("the server is not what it was: gateway %s, was %s", now, id)
	}
	if _, err := newer.compose(ctx, home, "--profile", "backup", "stop"); err != nil {
		t.Fatal(err)
	}

	moved := realAt(t, "v1.0.1", newDir, "neronet-server-test-b", images)
	defer remove(t, moved, home)
	if err := moved.TakeCopy(saved); err != nil {
		t.Fatal(err)
	}
	settle(t, "the move", moved, home, moved.Restore(ctx, home, string(sheet), false))
	signIn(t, home.URL(), ca(newDir), nil)
	if now := gatewayOf(t, moved, home); now != id {
		t.Errorf("the gateway was %s and is %s: every phone would need a new profile", id, now)
	}
}

// takePort holds port 443 of an address with a container until the named one could not start. The channel says whether that happened.
func takePort(t *testing.T, i *Installer, address, name string) <-chan bool {
	t.Helper()
	engine := i.Engine.(commandLine)
	const holder = "neronet-server-test-port"
	gone := func() { _, _ = engine.run(ctx, "", Pipes{}, "rm", "--force", holder) }
	remove := sync.OnceFunc(gone)
	t.Cleanup(remove)
	// The server of the test before this one is removed, and the port can still be taken for some seconds.
	for attempt := 1; ; attempt++ {
		out, err := engine.run(ctx, "", Pipes{}, "run", "--detach", "--rm", "--name", holder, "--publish", address+":443:443",
			"--entrypoint", "sleep", i.Images.Backup, "600")
		if err == nil {
			break
		}
		if portTaken(out) != "443" || attempt == 60 {
			holds, _ := exec.Command("ss", "--listening", "--tcp", "--numeric", "--processes", "sport = :443").CombinedOutput()
			t.Fatalf("%v: %s\n%s", err, out, holds)
		}
		gone()
		time.Sleep(time.Second)
	}
	failed := make(chan bool, 1)
	go func() {
		defer remove()
		for phase := ""; phase != "failed" && phase != "ready"; phase = i.Status().Phase {
			said, err := engine.run(ctx, "", Pipes{}, "inspect", "--format", "{{.State.Error}}", name)
			if err == nil && portTaken(said) == "443" {
				failed <- true
				return
			}
			time.Sleep(200 * time.Millisecond)
		}
		failed <- false
	}()
	return failed
}

// TestEnginePublicServer installs a server with a public name. Pebble, a test authority, stands in for Let's Encrypt
// and really visits port 80 before it gives the certificate.
func TestEnginePublicServer(t *testing.T) {
	images := realImages(t)
	public := Settings{Reach: Anywhere, Address: "console.neronet.test"}
	// Only the ports of one address: a program of GitHub's own computers has 127.0.0.2:443, and then nobody gets 0.0.0.0:443.
	here := HomeAddress()
	dir := t.TempDir()
	path := func(name string) string { return filepath.Join(dir, name) }
	config, err := os.ReadFile("../../docker/acme/pebble-config.json")
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range []string{"pebble", "issuer"} {
		if err := os.Mkdir(path(d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// Pebble's own address, for which these certificates serve as well.
	if err := writeCerts(path("pebble"), Settings{Reach: Home, Address: "127.0.0.1"}, time.Now(), "pebble"); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{
		"pebble/config.json": string(config),
		envFile: "NERONET_ACME_DIRECTORY=https://pebble:14000/dir\nNERONET_ACME_DIRECTORY_CA_FILE=./pebble/ca.crt\n" +
			"NERONET_ACME_CA_CERTIFICATES=/run/secrets/acme_directory_ca\nNERONET_TLS_WATCH_INTERVAL=1\n",
		"test.yml": `services:
  pebble:
    image: ghcr.io/letsencrypt/pebble:2.10.1
    profiles: [late]
    command: ["-config", "/test/config.json", "-strict=false"]
    environment: { PEBBLE_VA_NOSLEEP: "1", PEBBLE_WFE_NONCEREJECT: "0" }
    volumes:
      - ./pebble/config.json:/test/config.json:ro
      - ./pebble/server.crt:/test/certs/endpoint.crt:ro
      - ./pebble/server.key:/test/certs/endpoint.key:ro
    ports: ["127.0.0.1:15000:15000"]
    networks: [neronet-isolated-mesh]
  gateway:
    environment: { SOVEREIGN_CONTROL_PLANE_CA: /issuer/ca.crt }
    volumes: ["./issuer:/issuer:ro"]
  frontend:
    ports: !override ["` + here + `:80:80", "` + here + `:443:8443"]
`,
	} {
		if err := os.WriteFile(path(name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	i := realAt(t, "v1.0.0", dir, "neronet-server-test-c", images)
	i.more = []string{"test.yml"}
	defer remove(t, i, public)

	// Pebble makes the root it issues from when it starts; the gateway needs it before it can trust the site.
	go func() {
		pem, _ := os.ReadFile(path("pebble/ca.crt"))
		roots := x509.NewCertPool()
		roots.AppendCertsFromPEM(pem)
		client := http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: roots}}, Timeout: 5 * time.Second}
		for range 1200 {
			if res, err := client.Get("https://127.0.0.1:15000/roots/0"); err == nil {
				b, _ := io.ReadAll(res.Body)
				_ = res.Body.Close()
				if res.StatusCode == http.StatusOK && durable.Write(path("issuer/ca.crt"), b, 0o644) == nil {
					return
				}
			}
			time.Sleep(200 * time.Millisecond)
		}
	}()
	// Port 443 is taken until the console has failed to start once: Docker then takes the container's network away.
	free := takePort(t, i, here, "neronet-server-test-c-frontend-1")
	// The authority cannot be reached before three attempts have failed, as when a name or a router is ready late. The
	// times between them are those of a real server.
	came := make(chan string, 1)
	go func() {
		for i.Status().Phase != "failed" {
			if log, _ := i.compose(ctx, public, "logs", "acme"); strings.Count(log, "this pass failed") >= 3 {
				waiting := i.Status().Waiting
				if _, err := i.compose(ctx, public, "up", "--detach", "--no-deps", "pebble"); err != nil {
					came <- err.Error()
				} else if waiting == nil || waiting.Code != "waits_certificate" {
					came <- "the guide does not say what it is waiting for"
				} else {
					came <- ""
				}
				return
			}
			time.Sleep(time.Second)
		}
		came <- "the installation ended before three attempts had failed"
	}()
	settle(t, "the installation", i, public, i.Install(ctx, public, me))
	if problem := <-came; problem != "" {
		t.Error(problem)
	}
	if !<-free {
		t.Error("the port was never in the way: this test did not try what it is for")
	}
	dial := func(ctx context.Context, network, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, network, here+":443")
	}
	signIn(t, public.URL(), path("issuer/ca.crt"), dial)
	gatewayOf(t, i, public)
}
