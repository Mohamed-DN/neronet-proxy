//go:build rgwit

package remotegw

import (
	"bufio"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

const (
	standInName = "standby.example.test"
	standInAt   = "127.0.0.1:8449"
)

// site is a TLS service with a certificate for one name.
type site struct {
	net.Listener
	fp string

	mu     sync.Mutex
	caller string   // address of the last connection
	protos []string // which it offered
}

func newSite(t *testing.T, at, name string) *site {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	leaf := &x509.Certificate{SerialNumber: big.NewInt(time.Now().UnixNano()), NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), DNSNames: []string{name}}
	der, err := x509.CreateCertificate(rand.Reader, leaf, leaf, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	s := &site{fp: fingerprint(der)}
	if s.Listener, err = net.Listen("tcp", at); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	cfg := &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}, NextProtos: []string{"http/1.1", "acme-tls/1"},
		GetConfigForClient: func(h *tls.ClientHelloInfo) (*tls.Config, error) {
			s.mu.Lock()
			s.protos = h.SupportedProtos
			s.mu.Unlock()
			return nil, nil
		}}
	go s.serve(s.Listener, cfg)
	return s
}

func (s *site) serve(l net.Listener, cfg *tls.Config) {
	for {
		c, err := l.Accept()
		if err != nil {
			return
		}
		go func() {
			defer c.Close()
			_ = c.SetDeadline(time.Now().Add(5 * time.Second))
			s.mu.Lock()
			s.caller, _, _ = net.SplitHostPort(c.RemoteAddr().String())
			s.mu.Unlock()
			if t := tls.Server(c, cfg); t.Handshake() == nil {
				_, _ = bufio.NewReader(t).ReadByte()
			}
		}()
	}
}

func (s *site) last() (string, []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.caller, s.protos
}

// owner is the service that has 443 already: a listener that the swap closes and opens again.
func owner(t *testing.T, of *site, public string) (release, restore string, has func() bool) {
	var mu sync.Mutex
	var held net.Listener
	take := func() error {
		mu.Lock()
		defer mu.Unlock()
		if held != nil {
			return nil
		}
		l, err := net.Listen("tcp", public+":443")
		if err != nil {
			return err
		}
		held = l
		go func() {
			for {
				c, err := l.Accept()
				if err != nil {
					return
				}
				go relayTo(c, of.Addr().String())
			}
		}()
		return nil
	}
	leave := func() {
		mu.Lock()
		defer mu.Unlock()
		if held != nil {
			_ = held.Close()
			held = nil
		}
	}
	ask := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/release" {
			leave()
		} else if err := take(); err != nil {
			http.Error(w, err.Error(), http.StatusConflict)
		}
	}))
	t.Cleanup(func() { ask.Close(); leave() })
	if err := take(); err != nil {
		t.Fatal(err)
	}
	return "curl -fsS " + ask.URL + "/release", "curl -fsS " + ask.URL + "/restore", func() bool { mu.Lock(); defer mu.Unlock(); return held != nil }
}

func relayTo(c net.Conn, to string) {
	defer c.Close()
	b, err := net.Dial("tcp", to)
	if err != nil {
		return
	}
	defer b.Close()
	go func() { _, _ = bufio.NewReader(c).WriteTo(b); _ = b.(*net.TCPConn).CloseWrite() }()
	_, _ = bufio.NewReader(b).WriteTo(c)
}

// callersSeen runs a second router with the file of the first. A PROXY line gives it callers this computer cannot make.
func callersSeen(t *testing.T, dir, conf string, standIn *site, want map[string]string) {
	t.Helper()
	const at = "127.0.0.1:8451"
	conf = regexp.MustCompile(`(?m)^        listen .*$`).ReplaceAllString(conf, "        listen "+at+" proxy_protocol;\n        set_real_ip_from 127.0.0.1;")
	conf = strings.Replace(conf, "/router.pid", "/callers.pid", 1)
	file := filepath.Join(dir, "callers.conf")
	if err := os.WriteFile(file, []byte(conf), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("nginx", "-c", file, "-g", "daemon off;")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Signal(syscall.SIGTERM); _ = cmd.Wait() }()
	for caller, source := range want {
		var c net.Conn
		var err error
		for range 100 {
			if c, err = net.Dial("tcp", at); err == nil {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
		if err != nil {
			t.Fatal(err)
		}
		family, to := "TCP4", "192.0.2.1"
		if strings.Contains(caller, ":") {
			family, to = "TCP6", "2001:db8::1"
		}
		_, _ = fmt.Fprintf(c, "PROXY %s %s %s 1234 443\r\n", family, caller, to)
		err = tls.Client(c, &tls.Config{ServerName: standInName, InsecureSkipVerify: true}).Handshake() //nolint:gosec // a probe of a test rig
		_ = c.Close()
		if seen, _ := standIn.last(); err != nil || seen != source {
			t.Errorf("%s comes from %s, not %s (%v)", caller, seen, source, err)
		}
	}
}

// The stand-in for survival mode has a name of its own on the shared port (ADR 0097).
func TestTheStandInHasItsOwnNameOnPort443(t *testing.T) {
	script := need(t, "SWAP_SCRIPT")
	if os.Geteuid() != 0 {
		t.Skip("binds 443: run as root in the container")
	}
	dir, public := t.TempDir(), publicAddr(t)
	other, nero := newSite(t, oldBackend, oldSNI), newSite(t, neroListen, neroSNI)
	release, restore, has := owner(t, other, public)
	rig := &swapRig{t: t, script: script, dir: dir, public: public, conf: filepath.Join(dir, "swap.conf")}
	router := filepath.Join(dir, "router.conf")
	write := func(more string) {
		t.Helper()
		if err := os.WriteFile(rig.conf, fmt.Appendf(nil, `NERONET_SNI=%s
OTHER_SNI=%s
OTHER_BACKEND=%s
PUBLIC_ADDR=%s
LISTEN_ADDRS="%s:443"
ROUTER_CONF=%s
ROUTER_PID=%s/router.pid
STATE_FILE=%s/state
PROBE_DEADLINE=4
RELEASE_CMD="%s"
RESTORE_CMD="%s"
ROUTER_START_CMD="nginx -c %s >/dev/null 2>&1"
ROUTER_STOP_CMD="kill -TERM \$(cat %s/router.pid); while [ -f %s/router.pid ]; do sleep 0.01; done"
%s
`, neroSNI, oldSNI, oldBackend, public, public, router, dir, dir, release, restore, router, dir, dir, more), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	shows := func(name, want string) {
		t.Helper()
		if fp, err := tlsFingerprint(public+":443", name); err != nil || fp != want {
			t.Errorf("%s: %s, %v, want %s", name, fp, err, want)
		}
	}
	back := func() {
		t.Helper()
		if _, code := rig.run("rollback"); code != 0 || !has() || routerRunning(dir) {
			t.Fatalf("rollback: exit %d", code)
		}
	}

	t.Run("without it the router's file is the one of before", func(t *testing.T) {
		write("")
		if _, code := rig.run("apply", "--yes"); code != 0 {
			t.Fatal(code)
		}
		module, rest, _ := strings.Cut(string(mustRead(t, router)), "# Written")
		if strings.Count(module, "\n") > 1 {
			t.Errorf("more than the module's line: %s", module)
		}
		if want := fmt.Sprintf(` by neronet-443-swap. Edit swap.conf and run the tool again, not this file.
worker_processes auto;
pid %s/router.pid;
error_log stderr warn;
events { worker_connections 4096; }
stream {
    map $ssl_preread_server_name $neronet_backend {
        nero.example.test 127.0.0.1:8445;
        default 127.0.0.1:8444;
    }
    server {
        listen %s:443;
        ssl_preread on;
        proxy_pass $neronet_backend;
        proxy_connect_timeout 5s;
        proxy_timeout 1h;
        access_log off;
    }
}
`, dir, public); rest != want {
			t.Errorf("got%s", rest)
		}
		back()
	})

	t.Run("what may not be", func(t *testing.T) {
		for _, bad := range []string{
			"STANDIN_SNI=" + standInName + "\nSTANDIN_BACKEND=0.0.0.0:8449",
			"STANDIN_SNI=" + standInName + "\nSTANDIN_BACKEND=192.0.2.1:8449",
			"STANDIN_SNI=" + neroSNI, "STANDIN_SNI=" + oldSNI, "RELAY_SNI=Standby.example.test\nSTANDIN_SNI=" + standInName,
			"STANDIN_SNI='a.example b.example'", "STANDIN_SNI='*.example.test'",
			"STANDIN_SNI=" + standInName, // nobody listens there
		} {
			write(bad)
			if _, code := rig.run("apply", "--yes"); code != 1 || !has() || routerRunning(dir) {
				t.Errorf("%s: exit %d, or something changed", bad, code)
			}
		}
	})

	t.Run("each name goes to its own", func(t *testing.T) {
		standIn := newSite(t, standInAt, standInName)
		defer standIn.Close()
		write("STANDIN_SNI=" + standInName)
		if _, code := rig.run("apply", "--yes"); code != 0 {
			t.Fatal(code)
		}
		shows(standInName, standIn.fp)
		shows(oldSNI, other.fp)
		shows(neroSNI, nero.fp)
		shows(wrongSNI, other.fp)
		shows(strings.ToUpper(standInName), standIn.fp)
		_, tail, _ := strings.Cut(public, ".")
		if caller, _ := standIn.last(); caller != "127."+tail {
			t.Errorf("the caller %s comes from %s", public, caller)
		}
		shows(oldSNI, other.fp)
		if caller, _ := other.last(); caller != "127.0.0.1" {
			t.Errorf("the other service sees its callers come from %s now", caller)
		}
		callersSeen(t, dir, string(mustRead(t, router)), standIn, map[string]string{
			"203.0.113.7": "127.0.113.7", "203.0.113.8": "127.0.113.8", "9.0.0.1": "127.0.0.2", "2001:db8::7": "127.0.0.2", "::1": "127.0.0.2",
		})
		// The authority's question for a certificate goes by the name as well.
		c, err := tls.Dial("tcp", public+":443", &tls.Config{ServerName: standInName, NextProtos: []string{"acme-tls/1"}, InsecureSkipVerify: true}) //nolint:gosec // a probe of a test rig
		if err != nil {
			t.Fatal(err)
		}
		_ = c.Close()
		if _, protos := standIn.last(); !slices.Equal(protos, []string{"acme-tls/1"}) || c.ConnectionState().NegotiatedProtocol != "acme-tls/1" {
			t.Errorf("the stand-in was offered %v", protos)
		}
		back()
		shows(oldSNI, other.fp)
	})

	t.Run("a stand-in that goes away during the swap takes everything back", func(t *testing.T) {
		standIn := newSite(t, standInAt, standInName)
		away := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { _ = standIn.Close() }))
		defer away.Close()
		write("STANDIN_SNI=" + standInName + "\nRELEASE_CMD=\"" + release + "; curl -fsS " + away.URL + "\"")
		if _, code := rig.run("apply", "--yes"); code != 2 || !has() || routerRunning(dir) {
			t.Fatalf("exit %d", code)
		}
		shows(oldSNI, other.fp)
	})

	t.Run("on a port that is shared already, a failure leaves the names of before", func(t *testing.T) {
		relay := newSite(t, "127.0.0.1:8447", relayName)
		defer relay.Close()
		restart := "\nRELAY_SNI=" + relayName + fmt.Sprintf(`
ROUTER_START_CMD="if [ -f %[1]s/router.pid ]; then kill -TERM \$(cat %[1]s/router.pid); while [ -f %[1]s/router.pid ]; do sleep 0.01; done; fi; nginx -c %[2]s >/dev/null 2>&1"`, dir, router)
		write(restart)
		if _, code := rig.run("apply", "--yes"); code != 0 {
			t.Fatalf("exit %d", code)
		}
		before := string(mustRead(t, router))
		all := func() {
			t.Helper()
			shows(oldSNI, other.fp)
			shows(neroSNI, nero.fp)
			shows(relayName, relay.fp)
		}
		all()
		if out, _ := rig.run("status"); !strings.Contains(out, "sni="+relayName+" -> "+relay.fp) {
			t.Fatalf("status does not say who answers for the relay:\n%s", out)
		}
		failing := func(name, more string) {
			t.Helper()
			standIn := newSite(t, standInAt, standInName)
			defer standIn.Close()
			away := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { _ = standIn.Close() }))
			defer away.Close()
			write(restart + "\nSTANDIN_SNI=" + standInName + "\n" + strings.ReplaceAll(more, "AWAY", "curl -fsS "+away.URL))
			if out, code := rig.run("apply", "--yes"); code == 0 || has() || !routerRunning(dir) || string(mustRead(t, router)) != before {
				t.Fatalf("%s: exit %d, the port is with the other service: %v\n%s", name, code, has(), out)
			}
			all()
		}
		failing("the stand-in goes away", `RELEASE_CMD="AWAY"`)
		failing("the port cannot be freed", `RELEASE_CMD=false`)
		failing("the router cannot be kept", `ROUTER_KEEP_CMD=false`)
		// The router does not come back at all: then the port is for the other service.
		standIn := newSite(t, standInAt, standInName)
		defer standIn.Close()
		write(restart + "\nSTANDIN_SNI=" + standInName + fmt.Sprintf(`
ROUTER_START_CMD="kill -TERM \$(cat %[1]s/router.pid); while [ -f %[1]s/router.pid ]; do sleep 0.01; done; false"
ROUTER_STOP_CMD=true`, dir))
		if _, code := rig.run("apply", "--yes"); code != 2 || !has() || routerRunning(dir) {
			t.Fatalf("exit %d", code)
		}
		shows(oldSNI, other.fp)
	})

	t.Run("the real one, before it has a certificate", func(t *testing.T) {
		program := filepath.Join(dir, "neronet-standin")
		if out, err := exec.Command("go", "build", "-o", program, "../../cmd/neronet-standin").CombinedOutput(); err != nil {
			t.Fatalf("%v\n%s", err, out)
		}
		state := filepath.Join(dir, "state-of-it")
		if out, err := exec.Command(program, "-init", "-state-dir", state).CombinedOutput(); err != nil {
			t.Fatalf("%v\n%s", err, out)
		}
		keyOf := func() string {
			public, _, _ := ed25519.GenerateKey(rand.Reader)
			return hex.EncodeToString(public)
		}
		log, _ := os.Create(filepath.Join(dir, "standin.log"))
		cmd := exec.Command(program, "-state-dir", state, "-listen-addr", standInAt, "-relay-listen-addr", "off",
			"-judge-url", "https://judge.invalid", "-judge-key", keyOf(), "-home-key", keyOf(),
			"-tls-name", standInName, "-acme-accept-terms", "-acme-directory", "https://127.0.0.1:1/")
		cmd.Stdout, cmd.Stderr = log, log
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
		waitFor(t, "the stand-in to listen", 10*time.Second, func() bool {
			c, err := net.Dial("tcp", standInAt)
			if err == nil {
				_ = c.Close()
			}
			return err == nil
		})
		write("STANDIN_SNI=" + standInName)
		if _, code := rig.run("apply", "--yes"); code != 0 {
			t.Fatalf("exit %d\n%s", code, mustRead(t, log.Name()))
		}
		client := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{TLSClientConfig: &tls.Config{ServerName: standInName, InsecureSkipVerify: true}}} //nolint:gosec // it has no certificate yet
		resp, err := client.Get("https://" + public + "/")
		if err != nil || resp.StatusCode != http.StatusNotFound {
			t.Errorf("asleep it says that nothing is there: %v, %v", resp, err)
		}
		back()
	})
}
