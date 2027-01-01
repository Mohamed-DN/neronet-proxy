package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/standin"
)

// writeCertificate puts a new self-signed certificate for 127.0.0.1 where cfg wants it.
func writeCertificate(t testing.TB, cfg settings, serial int64, end time.Time) *x509.Certificate {
	t.Helper()
	key := must(ecdsa.GenerateKey(elliptic.P256(), rand.Reader))
	tpl := &x509.Certificate{SerialNumber: big.NewInt(serial), Subject: pkix.Name{CommonName: "stand-in"}, NotBefore: end.Add(-90 * 24 * time.Hour), NotAfter: end,
		IPAddresses: []net.IP{net.ParseIP("127.0.0.1")}, DNSNames: []string{publicName}, IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature}
	der := must(x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key))
	for path, block := range map[string]*pem.Block{cfg.CertFile: {Type: "CERTIFICATE", Bytes: der}, cfg.KeyFile: {Type: "PRIVATE KEY", Bytes: must(x509.MarshalPKCS8PrivateKey(key))}} {
		if err := os.WriteFile(path, pem.EncodeToMemory(block), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return must(x509.ParseCertificate(der))
}

// fakeJudge checks what it is asked, and answers what the test says.
type fakeJudge struct {
	*httptest.Server
	mu      sync.Mutex
	next    word
	status  int
	asked   []report
	counter int64
}

func newFakeJudge(t testing.TB, dir string) (*fakeJudge, string) {
	j := &fakeJudge{next: word{Phase: "home"}, status: 200}
	j.Server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		j.mu.Lock()
		defer j.mu.Unlock()
		var e standin.Envelope
		var q reportRead
		if json.NewDecoder(r.Body).Decode(&e) != nil || standin.Open(own, standin.TypeJudgeRequest, &e, &q) != nil || r.URL.Path != "/v1/request" {
			w.WriteHeader(401)
			return
		}
		if q.Counter <= j.counter {
			w.WriteHeader(409)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": "counter", "counter": j.counter})
			return
		}
		j.counter = q.Counter
		j.asked = append(j.asked, report(q))
		if j.status != 200 {
			w.WriteHeader(j.status)
			return
		}
		_ = json.NewEncoder(w).Encode(j.next)
	}))
	t.Cleanup(j.Close)
	ca := filepath.Join(dir, "judge-ca.pem")
	if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: j.Certificate().Raw}), 0o600); err != nil {
		t.Fatal(err)
	}
	return j, ca
}

type reportRead report

func (*reportRead) Check() error { return nil }

func (j *fakeJudge) say(status int, w word) {
	j.mu.Lock()
	j.next, j.status = w, status
	j.mu.Unlock()
}

func (j *fakeJudge) last() (report, int) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if len(j.asked) == 0 {
		return report{}, 0
	}
	return j.asked[len(j.asked)-1], len(j.asked)
}

func goodSettings(t testing.TB, dir string) (settings, *fakeJudge, *x509.Certificate) {
	t.Helper()
	j, ca := newFakeJudge(t, dir)
	state := filepath.Join(dir, "state")
	if err := os.Mkdir(state, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keyPath(state), []byte(strings.Repeat("02", 32)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := settings{ListenAddr: "127.0.0.1:0", RelayAddr: "127.0.0.1:0", CertFile: filepath.Join(dir, "tls.crt"), KeyFile: filepath.Join(dir, "tls.key"), StateDir: state,
		JudgeURL: j.URL, JudgeKey: judge, HomeKey: home, CAFile: ca, Every: 50 * time.Millisecond, Logf: t.Logf}
	return cfg, j, writeCertificate(t, cfg, 1, time.Now().Add(60*24*time.Hour))
}

func eventually(t testing.TB, what string, f func() bool) {
	t.Helper()
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if f() {
			return
		}
	}
	t.Fatalf("%s did not happen", what)
}

// The clock was a year ahead once, and is right again: the judge has counted that far, and still hears the stand-in.
func TestAJudgeThatCountedFurtherIsHeard(t *testing.T) {
	cfg, j, _ := goodSettings(t, t.TempDir())
	ahead := time.Now().Add(365 * 24 * time.Hour).UnixMilli()
	j.counter = ahead
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- run(ctx, cfg, func(net.Addr, net.Addr) {}) }()
	eventually(t, "a watch above the judge's number", func() bool { r, n := j.last(); return n > 1 && r.Counter > ahead })
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

// The program as it runs, over TLS, with a judge: asleep, standing in, stopped.
func TestTheWholeProgram(t *testing.T) {
	b := newBench(t) // only for what home and the judge send
	cfg, j, cert := goodSettings(t, t.TempDir())
	ctx, cancel := context.WithCancel(context.Background())
	addresses, done := make(chan [2]net.Addr, 1), make(chan error, 1)
	go func() { done <- run(ctx, cfg, func(a, r net.Addr) { addresses <- [2]net.Addr{a, r} }) }()
	at := <-addresses
	roots := x509.NewCertPool()
	roots.AddCert(cert)
	client := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: roots}, DisableKeepAlives: true}, Timeout: 5 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	send := func(method, url string, body []byte, credential string) (int, []byte) {
		t.Helper()
		r := must(http.NewRequest(method, url, bytes.NewReader(body)))
		if credential != "" {
			r.Header.Set("Authorization", "Bearer "+credential)
		}
		resp, err := client.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		return resp.StatusCode, must(io.ReadAll(resp.Body))
	}
	public, relay := "https://"+at[0].String(), "http://"+at[1].String()+"/v1/relay-keys"
	beat := must(json.Marshal(standin.BeatRequest{NodeID: nodeID(0), Nonce: strings.Repeat("0f", 16)}))

	eventually(t, "the first question", func() bool { _, n := j.last(); return n > 0 })
	if r, _ := j.last(); r.Ready || r.From != "standin" || r.Event != "watch" {
		t.Fatalf("%+v", r)
	}
	if status, _ := send("PUT", public+"/v1/box", b.boxBody(1, nil), ""); status != 200 {
		t.Fatalf("box: %d", status)
	}
	eventually(t, "ready", func() bool { r, _ := j.last(); return r.Ready && r.BoxNumber == 1 })
	if status, _ := send("POST", public+"/v1/beat", beat, nodeCred(0)); status != 503 {
		t.Fatalf("asleep, and a device gets %d", status)
	}
	if status, _ := send("GET", relay, nil, ""); status != 503 {
		t.Fatalf("asleep, and the relay gets %d", status)
	}

	j.say(200, b.word(b.grant(5, standin.KindNetwork, 60)))
	eventually(t, "an answer for the device", func() bool { status, _ := send("POST", public+"/v1/beat", beat, nodeCred(0)); return status == 200 })
	if status, body := send("GET", relay, nil, ""); status != 200 || !bytes.Contains(body, []byte(nodeKey(1))) {
		t.Fatalf("the relay gets %d %s", status, body)
	}
	// A judge that is dark, or answers nonsense, ends nothing before the grant does.
	j.say(500, word{})
	_, n := j.last()
	eventually(t, "more questions", func() bool { _, now := j.last(); return now > n+2 })
	j.say(200, word{})
	eventually(t, "more questions", func() bool { _, now := j.last(); return now > n+5 })
	if status, _ := send("GET", relay, nil, ""); status != 200 {
		t.Fatalf("the judge is dark, and the relay gets %d", status)
	}
	j.say(200, word{Phase: "closing", Number: 5, Stop: true})
	eventually(t, "the word that it stopped", func() bool { r, _ := j.last(); return r.Stopped != nil && *r.Stopped == 5 })
	if status, _ := send("POST", public+"/v1/beat", beat, nodeCred(0)); status != 503 {
		t.Fatalf("stopped, and a device gets %d", status)
	}
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

// Everything at once, for the race detector.
func TestManyAtOnce(t *testing.T) {
	b := newBench(t)
	b.nodes = 12
	b.put(1, nil)
	b.give(5, standin.KindPeople)
	var wg sync.WaitGroup
	for i := range 8 {
		wg.Go(func() {
			for range 6 {
				b.beatRaw(i, nodeCred(i))
				b.relay()
				_ = b.report(1)
				b.tidy()
			}
		})
	}
	boxes, words := [][]byte{}, []word{}
	for i := range 5 {
		boxes = append(boxes, b.boxBody(uint64(i+2), nil))
		words = append(words, b.word(b.grant(5, standin.KindPeople, 50+i)))
	}
	wg.Go(func() {
		for _, raw := range boxes {
			b.send("PUT", "/v1/box", raw, nil)
		}
	})
	wg.Go(func() {
		for _, w := range words {
			b.take(w)
		}
	})
	wg.Go(func() {
		w := b.browser()
		w.signIn(code(1))
		for i := 2; i < 7; i++ {
			w.block("device", nodeKey(i))
			w.do("GET", "/", nil)
		}
	})
	wg.Wait()
	if _, list := b.readList(); list.Last != 5 {
		t.Fatalf("%+v", list)
	}
}

func TestItDoesNotStartWithSomethingMissing(t *testing.T) {
	good, _, _ := goodSettings(t, t.TempDir())
	good.Logf = nil
	for name, change := range map[string]func(*settings){
		"no key":                        func(c *settings) { c.StateDir = t.TempDir() },
		"no judge key":                  func(c *settings) { c.JudgeKey = "" },
		"no home key":                   func(c *settings) { c.HomeKey = strings.ToUpper(home) },
		"home is the judge":             func(c *settings) { c.HomeKey = judge },
		"its own key as home's":         func(c *settings) { c.HomeKey = own },
		"a judge without TLS":           func(c *settings) { c.JudgeURL = "http://judge.example" },
		"a judge with a path":           func(c *settings) { c.JudgeURL += "/x" },
		"no certificate":                func(c *settings) { c.CertFile = "" },
		"the relay list for everybody":  func(c *settings) { c.RelayAddr = "0.0.0.0:0" },
		"believing any caller's header": func(c *settings) { c.AcceptProxy, c.ListenAddr = true, "0.0.0.0:0" },
	} {
		cfg := good
		change(&cfg)
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		if err := run(ctx, cfg, func(net.Addr, net.Addr) { t.Errorf("%s: started", name) }); err == nil {
			t.Errorf("%s: no error", name)
		}
		cancel()
	}
}

func TestInitAndCheck(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "new")
	var first, second bytes.Buffer
	if err := initKey(&first, dir); err != nil {
		t.Fatal(err)
	}
	if err := initKey(&second, dir); err != nil || first.String() != second.String() {
		t.Fatalf("the second time: %v %s", err, &second)
	}
	key := must(loadKey(dir))
	if !strings.Contains(first.String(), standin.PublicKey(key)) || strings.Contains(first.String(), fmt.Sprintf("%x", key.Seed())) || fileMode(t, keyPath(dir)) != 0o600 || fileMode(t, dir) != 0o700 {
		t.Fatal(first.String())
	}
	if err := os.Chmod(keyPath(dir), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := loadKey(dir); err == nil {
		t.Fatal("a key that others read is used")
	}
	for _, bad := range []string{"", strings.Repeat("0", 64), "zz"} {
		if err := os.WriteFile(keyPath(dir), []byte(bad), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := initKey(io.Discard, dir); err == nil {
			t.Fatalf("a broken key %q was replaced or used", bad)
		}
	}

	cfg, j, _ := goodSettings(t, t.TempDir())
	check := func(now time.Time) (bool, string) {
		var out bytes.Buffer
		all := checkAll(&out, cfg, now)
		return all, out.String()
	}
	if all, out := check(time.Now()); all || !strings.Contains(out, "MISSING  box from home") || strings.Count(out, "MISSING") != 1 {
		t.Fatal(out)
	}
	b := newBench(t)
	if err := newStore(cfg.StateDir).putBox(4, b.boxBody(4, nil), false); err != nil {
		t.Fatal(err)
	}
	if all, out := check(time.Now()); !all || !strings.Contains(out, "number 4") {
		t.Fatal(out)
	}
	if all, out := check(time.Now().Add(58 * 24 * time.Hour)); all || strings.Count(out, "MISSING") != 2 {
		t.Fatal(out)
	}
	j.Close()
	if all, out := check(time.Now()); all || !strings.Contains(out, "MISSING  judge") {
		t.Fatal(out)
	}
	if _, n := j.last(); n != 0 {
		t.Fatal("the check spoke for the stand-in")
	}
	if all, out := func() (bool, string) {
		var o bytes.Buffer
		return checkAll(&o, settings{RelayAddr: "off"}, time.Now()), o.String()
	}(); all || strings.Count(out, "MISSING") < 6 {
		t.Fatal(out)
	}
}

func TestARenewedCertificateIsRead(t *testing.T) {
	dir := t.TempDir()
	cfg := settings{CertFile: filepath.Join(dir, "c"), KeyFile: filepath.Join(dir, "k")}
	writeCertificate(t, cfg, 1, time.Now().Add(time.Hour))
	c := &certificate{certFile: cfg.CertFile, keyFile: cfg.KeyFile, logf: t.Logf}
	serial := func() int64 {
		t.Helper()
		return must(x509.ParseCertificate(must(c.get(nil)).Certificate[0])).SerialNumber.Int64()
	}
	if serial() != 1 {
		t.Fatal("not read")
	}
	writeCertificate(t, cfg, 2, time.Now().Add(time.Hour))
	if serial() != 1 {
		t.Fatal("read for each connection")
	}
	c.checked = time.Time{}
	if serial() != 2 {
		t.Fatal("the renewed one is not used")
	}
	_ = os.Remove(cfg.KeyFile)
	c.checked = time.Time{}
	if serial() != 2 {
		t.Fatal("half a renewal took the old one away")
	}
}

func TestConnectionsOfOneAddress(t *testing.T) {
	inner := must(net.Listen("tcp", "127.0.0.1:0"))
	l := limitListener(inner, true)
	defer l.Close()
	dial := func(line string) net.Conn {
		t.Helper()
		c := must(net.Dial("tcp", inner.Addr().String()))
		_, _ = io.WriteString(c, line)
		return c
	}
	accepted := make(chan net.Conn, 200)
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			accepted <- c
		}
	}()
	for _, bad := range []string{"GET / HTTP/1.1\r\n", "PROXY TCP4 x y 1 2\r\n", "PROXY UNKNOWN\r\n", strings.Repeat("P", 200), "PROXY TCP4 192.0.2.1 192.0.2.2 1 99999\r"} {
		c := dial(bad)
		if tcp, ok := c.(*net.TCPConn); ok {
			_ = tcp.CloseWrite()
		}
		_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
		if _, err := io.ReadAll(c); err != nil && strings.Contains(err.Error(), "timeout") {
			t.Errorf("%q was taken", bad)
		}
		_ = c.Close()
	}
	first := dial("PROXY TCP4 192.0.2.1 192.0.2.2 1000 443\r\nhello")
	c := <-accepted
	buf := make([]byte, 5)
	if _, err := io.ReadFull(c, buf); err != nil || string(buf) != "hello" || c.RemoteAddr().String() != "192.0.2.1:1000" {
		t.Fatalf("%s from %v, %v", buf, c.RemoteAddr(), err)
	}
	held := []net.Conn{first}
	for range connectionsPerAddress + 5 {
		held = append(held, dial("PROXY TCP4 192.0.2.1 192.0.2.2 1000 443\r\n"))
	}
	eventually(t, "the limit", func() bool { return len(accepted) == connectionsPerAddress-1 })
	other := dial("PROXY TCP6 2001:db8::1 2001:db8::2 1000 443\r\n")
	eventually(t, "somebody else", func() bool { return len(accepted) == connectionsPerAddress })
	_ = c.Close()
	eventually(t, "a place that is free again", func() bool {
		held = append(held, dial("PROXY TCP4 192.0.2.1 192.0.2.2 1000 443\r\n"))
		return len(accepted) > connectionsPerAddress
	})
	for _, c := range append(held, other) {
		_ = c.Close()
	}
}

// A router may bring each caller from an address of its own in 127.0.0.0/8. Only what it does not tell apart shares one.
func TestCallersOfARouterAreCountedApart(t *testing.T) {
	now := time.Now()
	l := newLimiter(allowance{2, time.Hour}, allowance{100, time.Hour})
	take := func(from string) (n int) {
		for range 5 {
			if l.take(source(net.TCPAddrFromAddrPort(netip.MustParseAddrPort(from))), now) {
				n++
			}
		}
		return n
	}
	for from, want := range map[string]int{"127.0.113.7:1": 2, "127.0.113.8:1": 2, "127.0.0.2:1": 2, "203.0.113.9:1": 2, "127.0.0.1:1": 5, "[::1]:1": 5} {
		if got := take(from); got != want {
			t.Errorf("%s: %d of 5 attempts, not %d", from, got, want)
		}
	}

	inner, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ln := limitListener(inner, false)
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_, _ = c.Write([]byte("x"))
		}
	}()
	open := func(from net.IP) bool {
		c, err := (&net.Dialer{LocalAddr: &net.TCPAddr{IP: from}}).Dial("tcp", inner.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = c.Close() })
		_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
		_, err = c.Read(make([]byte, 1))
		return err == nil
	}
	one, other := net.IPv4(127, 0, 113, 7), net.IPv4(127, 0, 113, 8)
	for range connectionsPerAddress {
		if !open(one) {
			t.Fatal("refused before the limit")
		}
	}
	if open(one) || !open(other) {
		t.Error("the limit of one caller is not its own")
	}
}
