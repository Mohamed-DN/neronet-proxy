package door

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const photos, notes = "photos.home.example.org", "notes.home.example.org"

func certificate(t *testing.T, names ...string) *tls.Certificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	c := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "test"}, DNSNames: names,
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true}
	der, err := x509.CreateCertificate(rand.Reader, c, c, key.Public(), key)
	if err != nil {
		t.Fatal(err)
	}
	leaf, _ := x509.ParseCertificate(der)
	return &tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key, Leaf: leaf}
}

type lab struct {
	*Door
	t      *testing.T
	socket string
	roots  *x509.CertPool
	mu     sync.Mutex
	log    strings.Builder
}

func (l *lab) logged() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.log.String()
}

func open(t *testing.T, change func(*Config)) *lab {
	t.Helper()
	l := &lab{t: t, socket: filepath.Join(t.TempDir(), "door"), roots: x509.NewCertPool()}
	cert := certificate(t, "*.home.example.org")
	l.roots.AddCert(cert.Leaf)
	c := Config{Certificate: func() (*tls.Certificate, error) { return cert, nil }, NodeUID: os.Getuid(),
		Logf: func(f string, a ...any) {
			l.mu.Lock()
			defer l.mu.Unlock()
			fmt.Fprintf(&l.log, f+"\n", a...)
		}}
	if change != nil {
		change(&c)
	}
	l.Door = New(c)
	listener, err := net.Listen("unix", l.socket)
	if err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- l.Serve(ctx, listener) }()
	t.Cleanup(func() {
		stop()
		if err := <-done; err != nil {
			t.Errorf("Serve: %v", err)
		}
	})
	return l
}

func (l *lab) bring(header string) net.Conn {
	l.t.Helper()
	c, err := net.Dial("unix", l.socket)
	if err != nil {
		l.t.Fatal(err)
	}
	l.t.Cleanup(func() { _ = c.Close() })
	_, _ = io.WriteString(c, header)
	return c
}

func header(service, device string) string {
	return fmt.Sprintf(`{"service":%q,"device":%q,"from":"100.64.0.9"}`+"\n", service, device)
}

// browser reaches the door for one service, as the node would for a device that may use it.
func (l *lab) browser(service string, http2 bool) *http.Client {
	return &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Transport: &http.Transport{
			ForceAttemptHTTP2: http2, TLSClientConfig: &tls.Config{RootCAs: l.roots},
			DialContext: func(context.Context, string, string) (net.Conn, error) { return l.bring(header(service, "phone")), nil },
		},
	}
}

func program(t *testing.T, id, name string, h http.HandlerFunc) Service {
	t.Helper()
	s := httptest.NewServer(h)
	t.Cleanup(s.Close)
	return Service{ID: id, Name: name, Target: Target{Scheme: "http", Address: netip.MustParseAddrPort(s.Listener.Addr().String())}}
}

func (l *lab) serveAll(services ...Service) {
	l.t.Helper()
	if err := l.SetServices(services); err != nil {
		l.t.Fatal(err)
	}
}

func ask(t *testing.T, c *http.Client, method, url string, set map[string]string) (*http.Response, string) {
	t.Helper()
	r, err := http.NewRequest(method, url, nil)
	if err != nil {
		t.Fatal(err)
	}
	for k, v := range set {
		if k == "Host" {
			r.Host = v
			continue
		}
		r.Header[k] = []string{v} // as written, also names Go would change
	}
	a, err := c.Do(r)
	if err != nil {
		t.Fatalf("%s %s: %v", method, url, err)
	}
	defer func() { _ = a.Body.Close() }()
	b, _ := io.ReadAll(a.Body)
	return a, string(b)
}

func TestAPageIsServedAndItsProgramLearnsWhoCalls(t *testing.T) {
	for _, http2 := range []bool{false, true} {
		l := open(t, nil)
		got := make(chan *http.Request, 1)
		var from string
		l.serveAll(program(t, "s1", photos, func(w http.ResponseWriter, r *http.Request) {
			from = r.RemoteAddr
			got <- r
			_, _ = io.WriteString(w, "hello")
		}))
		a, body := ask(t, l.browser("s1", http2), "GET", "https://"+photos+"/a%2Fb?q=1;2&secret=x", map[string]string{
			"X-Forwarded-For": "1.2.3.4", "X-Forwarded-User": "admin", "Remote-User": "admin", "X-Remote-User": "admin",
			"Remote_User": "admin", "X_forwarded_for": "1.2.3.4", "Forwarded": "for=1.2.3.4", "X-Authentik-Username": "admin",
			"X-Real-Ip": "1.2.3.4", "X-Webauth-User": "admin", "Tailscale-User-Login": "admin", "X-Original-Url": "/admin",
			"X-User": "admin", "X-Email": "admin", "X-Token-User-Name": "admin", "X-Goog-Authenticated-User-Email": "admin",
			"X-Pomerium-Claim-Email": "admin", "X-Ms-Client-Principal": "admin", "X-Ms-Client-Principal-Name": "admin",
			"X-Envoy-External-Address": "1.2.3.4", "Fastly-Client-Ip": "1.2.3.4", "X-Host": "admin",
			"Cookie": "session=mine", "Authorization": "Bearer mine", "X-Requested-With": "XMLHttpRequest",
		})
		if a.StatusCode != 200 || body != "hello" || (a.ProtoMajor == 2) != http2 {
			t.Fatalf("answer %s %d %q", a.Proto, a.StatusCode, body)
		}
		r := <-got
		if r.Host != photos || r.RequestURI != "/a%2Fb?q=1;2&secret=x" {
			t.Errorf("the program was asked for %s %s", r.Host, r.RequestURI)
		}
		if !strings.HasPrefix(from, "127.0.0.2:") {
			t.Errorf("the program was called from %s, as if by its own machine", from)
		}
		for k, want := range map[string]string{"X-Forwarded-For": "100.64.0.9", "X-Forwarded-Proto": "https", "X-Forwarded-Host": photos,
			"Cookie": "session=mine", "Authorization": "Bearer mine", "X-Requested-With": "XMLHttpRequest"} {
			if v := r.Header[k]; len(v) != 1 || v[0] != want {
				t.Errorf("%s is %q, want %q", k, v, want)
			}
			delete(r.Header, k)
		}
		for k, v := range r.Header {
			if isForeign(k) || strings.Contains(strings.Join(v, ""), "admin") || strings.Contains(strings.Join(v, ""), "1.2.3.4") {
				t.Errorf("%s: %q came through", k, v)
			}
		}
		time.Sleep(20 * time.Millisecond)
		if out := l.logged(); !strings.Contains(out, "service s1 device phone: 200, 5 bytes") || strings.Contains(out, "secret") || strings.Contains(out, "a%2Fb") {
			t.Errorf("log: %q", out)
		}
	}
}

func TestOnlyTheServiceTheNodeLetTheDeviceInFor(t *testing.T) {
	l := open(t, nil)
	reached := false
	l.serveAll(program(t, "s1", photos, func(http.ResponseWriter, *http.Request) {}),
		program(t, "s2", notes, func(http.ResponseWriter, *http.Request) { reached = true }))
	for _, http2 := range []bool{false, true} {
		c := l.browser("s1", http2)
		// Another name in the handshake.
		if a, err := c.Get("https://" + notes + "/"); err == nil {
			_ = a.Body.Close()
			t.Error("a connection for one service took the name of another")
		}
		// Another name in the request, on a connection that is open already.
		if a, _ := ask(t, c, "GET", "https://"+photos+"/", nil); a.StatusCode != 200 {
			t.Errorf("its own page answers %d", a.StatusCode)
		}
		if a, _ := ask(t, c, "GET", "https://"+photos+"/", map[string]string{"Host": notes}); a.StatusCode != http.StatusMisdirectedRequest {
			t.Errorf("the name of another service answers %d", a.StatusCode)
		}
	}
	if reached {
		t.Error("the other program was reached")
	}
}

// Without https the door says where the page is, and shows nothing of it.
func TestWhoComesWithoutHTTPSIsSentOn(t *testing.T) {
	l := open(t, nil)
	l.serveAll(program(t, "a", "photos.home.example.org", func(http.ResponseWriter, *http.Request) { t.Error("the program was asked") }))
	for _, c := range []struct {
		request, to string
		status      int
	}{
		{"GET /album/7?big=1 HTTP/1.1\r\nHost: photos.home.example.org\r\n\r\n", "https://photos.home.example.org/album/7?big=1", 307},
		{"HEAD / HTTP/1.1\r\nHost: photos.home.example.org:80\r\n\r\n", "https://photos.home.example.org/", 307},
		{"GET / HTTP/1.1\r\nHost: elsewhere.example\r\n\r\n", "https://photos.home.example.org/", 307},
		{"GET http://elsewhere.example/x HTTP/1.1\r\nHost: elsewhere.example\r\n\r\n", "https://photos.home.example.org/x", 307},
		{"GET //elsewhere.example/x HTTP/1.1\r\nHost: photos.home.example.org\r\n\r\n", "https://photos.home.example.org//elsewhere.example/x", 307},
		{"POST /sign-in HTTP/1.1\r\nHost: photos.home.example.org\r\nContent-Length: 3\r\n\r\na=b", "", 405},
	} {
		in := l.bring(`{"service":"a","device":"phone","from":"100.64.0.9","plain":true}` + "\n" + c.request)
		_ = in.SetReadDeadline(time.Now().Add(5 * time.Second))
		all, err := io.ReadAll(in)
		if err != nil {
			t.Fatalf("%q: %v", c.request, err)
		}
		a, err := http.ReadResponse(bufio.NewReader(bytes.NewReader(all)), nil)
		if err != nil || a.StatusCode != c.status || a.Header.Get("Location") != c.to {
			t.Errorf("%q: %q, %v", c.request, all, err)
		}
	}
	closedSoon(t, l.bring(`{"service":"a","device":"phone","from":"100.64.0.9","plain":true}`+"\nnonsense\r\n\r\n"), "nonsense")
	closedSoon(t, l.bring(`{"service":"b","device":"phone","from":"100.64.0.9","plain":true}`+"\n"), "another service")
	if log := l.logged(); strings.Contains(log, "album") {
		t.Errorf("the log says what was read: %s", log)
	}
}

func TestAServiceThatIsGoneIsClosed(t *testing.T) {
	l := open(t, nil)
	s := program(t, "s1", photos, func(http.ResponseWriter, *http.Request) {})
	l.serveAll(s)
	c := l.browser("s1", true)
	if a, _ := ask(t, c, "GET", "https://"+photos+"/", nil); a.StatusCode != 200 {
		t.Fatalf("before: %d", a.StatusCode)
	}
	l.serveAll()
	if a, err := c.Get("https://" + photos + "/"); err == nil {
		_ = a.Body.Close()
		t.Errorf("after: %d", a.StatusCode)
	}
}

func TestNeighboursCannotChangeAnything(t *testing.T) {
	l := open(t, nil)
	reached := 0
	count := func(http.ResponseWriter, *http.Request) { reached++ }
	loose := program(t, "s2", notes, count)
	loose.OtherOrigins = true
	l.serveAll(program(t, "s1", photos, count), loose)
	for _, c := range []struct {
		service, name, method string
		set                   map[string]string
		ok                    bool
	}{
		{"s1", photos, "POST", map[string]string{"Origin": "https://" + notes}, false},
		{"s1", photos, "POST", map[string]string{"Origin": "null"}, false},
		{"s1", photos, "POST", map[string]string{"Sec-Fetch-Site": "same-site"}, false},
		{"s1", photos, "DELETE", map[string]string{"Sec-Fetch-Site": "cross-site"}, false},
		{"s1", photos, "GET", map[string]string{"Origin": "https://" + notes, "Connection": "Upgrade", "Upgrade": "websocket"}, false},
		{"s1", photos, "GET", map[string]string{"Connection": "Upgrade", "Upgrade": "h2c"}, false},
		{"s1", photos, "POST", map[string]string{"Origin": "https://" + photos}, true},
		{"s1", photos, "POST", map[string]string{"Sec-Fetch-Site": "same-origin", "Origin": "https://" + photos}, true},
		{"s1", photos, "POST", nil, true}, // an app, which is no page
		{"s1", photos, "GET", map[string]string{"Sec-Fetch-Site": "cross-site"}, true},
		{"s2", notes, "POST", map[string]string{"Origin": "https://" + photos}, true},
	} {
		before := reached
		a, _ := ask(t, l.browser(c.service, false), c.method, "https://"+c.name+"/", c.set)
		if (a.StatusCode == 200) != c.ok || (reached > before) != c.ok {
			t.Errorf("%s %s %v: %d", c.method, c.name, c.set, a.StatusCode)
		}
	}
}

func TestWhatAProgramSaysFitsItsName(t *testing.T) {
	l := open(t, nil)
	var self string
	s := program(t, "s1", photos, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Alt-Svc", `h3=":443"`)
		w.Header().Set("Clear-Site-Data", `"cookies"`)
		w.Header().Add("Set-Cookie", "a=1; Domain=home.example.org; Path=/; HttpOnly")
		w.Header().Add("Set-Cookie", "b=domain; path=/;DOMAIN = .example.org")
		w.Header().Set("Location", map[string]string{"/1": "http://" + self + "/in?x=1", "/2": "http://" + photos + "/in",
			"/3": "/in", "/4": "https://elsewhere.example.com/in"}[r.URL.Path])
		w.WriteHeader(http.StatusFound)
	})
	self = s.Target.Address.String()
	l.serveAll(s)
	for path, want := range map[string]string{"/1": "https://" + photos + "/in?x=1", "/2": "https://" + photos + "/in", "/3": "/in",
		"/4": "https://elsewhere.example.com/in"} {
		a, _ := ask(t, l.browser("s1", true), "GET", "https://"+photos+path, nil)
		if got := a.Header.Get("Location"); got != want {
			t.Errorf("%s leads to %q, want %q", path, got, want)
		}
		if a.Header.Get("Alt-Svc")+a.Header.Get("Clear-Site-Data") != "" {
			t.Error("Alt-Svc or Clear-Site-Data came through")
		}
		if c := a.Header["Set-Cookie"]; len(c) != 2 || c[0] != "a=1; Path=/; HttpOnly" || c[1] != "b=domain; path=/" {
			t.Errorf("cookies %q", c)
		}
	}
}

func TestAWebSocketGoesThrough(t *testing.T) {
	l := open(t, nil)
	l.serveAll(program(t, "s1", photos, func(w http.ResponseWriter, _ *http.Request) {
		c, rw, err := http.NewResponseController(w).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		defer func() { _ = c.Close() }()
		_, _ = io.WriteString(c, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
		line, _ := rw.ReadString('\n')
		_, _ = io.WriteString(c, "you said "+line)
	}))
	c := tls.Client(l.bring(header("s1", "phone")), &tls.Config{RootCAs: l.roots, ServerName: photos})
	_, _ = io.WriteString(c, "GET /ws HTTP/1.1\r\nHost: "+photos+"\r\nOrigin: https://"+photos+"\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
	read := bufio.NewReader(c)
	a, err := http.ReadResponse(read, nil)
	if err != nil || a.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("%v %v", a, err)
	}
	_, _ = io.WriteString(c, "hi\n")
	if line, err := read.ReadString('\n'); line != "you said hi\n" {
		t.Errorf("%q %v", line, err)
	}
}

func TestWhatIsOpenEndsWhenItsPageChanges(t *testing.T) {
	l := open(t, nil)
	endless := func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "begin\n")
		_ = http.NewResponseController(w).Flush()
		<-r.Context().Done()
	}
	first, second := program(t, "s1", photos, endless), program(t, "s2", notes, endless)
	l.serveAll(first, second)
	start := func(s Service) *bufio.Reader {
		a, err := l.browser(s.ID, true).Get("https://" + s.Name + "/")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = a.Body.Close() })
		read := bufio.NewReader(a.Body)
		if line, err := read.ReadString('\n'); line != "begin\n" {
			t.Fatalf("%q %v", line, err)
		}
		return read
	}
	changed, same := start(first), start(second)
	first.OtherOrigins = true
	l.serveAll(first, second)
	ended := make(chan string, 2)
	go func() { _, _ = changed.ReadByte(); ended <- "changed" }()
	go func() { _, _ = same.ReadByte(); ended <- "same" }()
	select {
	case which := <-ended:
		if which != "changed" {
			t.Error("the download from the page that stayed was ended")
		}
	case <-time.After(5 * time.Second):
		t.Error("the download from the page that changed goes on")
	}
	select {
	case <-ended:
		t.Error("the download from the page that stayed was ended")
	case <-time.After(200 * time.Millisecond):
	}
}

func TestAnHTTPSProgramIsKnownByItsKey(t *testing.T) {
	changed := make(chan string, 1)
	l := open(t, func(c *Config) { c.KeyChanged = func(s string) { changed <- s } })
	reached := false
	p := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { reached = true }))
	t.Cleanup(p.Close)
	s := Service{ID: "s1", Name: photos, Target: Target{Scheme: "https", Address: netip.MustParseAddrPort(p.Listener.Addr().String()),
		Keys: []string{strings.Repeat("0", 64)}}}
	l.serveAll(s)
	a, body := ask(t, l.browser("s1", true), "GET", "https://"+photos+"/", map[string]string{"Accept-Language": "it-IT,it;q=0.9"})
	if a.StatusCode != http.StatusBadGateway || reached || !strings.Contains(body, "bloccata per sicurezza") || strings.Contains(body, "127.0.0.1") {
		t.Errorf("another key: %d %v %s", a.StatusCode, reached, body)
	}
	if got := <-changed; got != "s1" {
		t.Errorf("told of %q", got)
	}
	s.Target.Keys = append(s.Target.Keys, KeyOf(p.Certificate()))
	l.serveAll(s)
	if a, _ := ask(t, l.browser("s1", true), "GET", "https://"+photos+"/", nil); a.StatusCode != 200 || !reached {
		t.Errorf("its own key: %d", a.StatusCode)
	}
}

func TestTheDoorSaysHowItsPagesAreDoing(t *testing.T) {
	l := open(t, func(c *Config) { c.Closed = []netip.AddrPort{netip.MustParseAddrPort("127.0.0.1:5000")} })
	secure := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	t.Cleanup(secure.Close)
	good := program(t, "good", photos, func(http.ResponseWriter, *http.Request) {})
	off := program(t, "off", notes, nil)
	off.Target.Address = netip.MustParseAddrPort("127.0.0.1:1")
	elsewhere := good
	elsewhere.ID, elsewhere.Name = "elsewhere", "photos.other.example.org"
	own := good
	own.ID, own.Name, own.Target.Address = "own", "own.home.example.org", netip.MustParseAddrPort("127.0.0.1:5000")
	new := Service{ID: "new", Name: "new.home.example.org",
		Target: Target{Scheme: "https", Address: netip.MustParseAddrPort(secure.Listener.Addr().String())}}
	known := new
	known.ID, known.Name, known.Target.Keys = "known", "known.home.example.org", []string{KeyOf(secure.Certificate())}
	_ = l.SetServices([]Service{good, off, elsewhere, own, new, known})
	ctx, stop := context.WithCancel(context.Background())
	t.Cleanup(stop)
	go l.Watch(ctx)

	want := map[string]State{
		"good": {ID: "good", State: Answers}, "off": {ID: "off", State: NoAnswer}, "known": {ID: "known", State: Answers},
		"elsewhere": {ID: "elsewhere", State: NoCertificate}, "own": {ID: "own", State: Refused},
		"new": {ID: "new", State: OtherKey, Key: KeyOf(secure.Certificate())},
	}
	var got map[string]State
	for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
		c := l.bring(`{"states":true}` + "\n")
		var said []State
		if err := json.NewDecoder(c).Decode(&said); err != nil {
			t.Fatal(err)
		}
		got = map[string]State{}
		for _, s := range said {
			got[s.ID] = s
		}
		if maps.Equal(got, want) {
			break
		}
	}
	if !maps.Equal(got, want) {
		t.Errorf("got %v\nwant %v", got, want)
	}
	if a, _ := ask(t, l.browser("new", true), "GET", "https://new.home.example.org/", nil); a.StatusCode != http.StatusBadGateway {
		t.Errorf("a page whose key nobody accepted: %d", a.StatusCode)
	}
}

func TestAProgramThatIsOffIsExplained(t *testing.T) {
	l := open(t, nil)
	s := program(t, "s1", photos, nil)
	free, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Target.Address = netip.MustParseAddrPort(free.Addr().String())
	_ = free.Close()
	l.serveAll(s)
	a, body := ask(t, l.browser("s1", true), "GET", "https://"+photos+"/", nil)
	if a.StatusCode != http.StatusBadGateway || !strings.Contains(body, "Application unavailable") || strings.Contains(body, "127.0.0.1") {
		t.Errorf("%d %s", a.StatusCode, body)
	}
}

func closedSoon(t *testing.T, c net.Conn, what string) {
	t.Helper()
	_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
	if _, err := c.Read(make([]byte, 1)); err == nil || os.IsTimeout(err) {
		t.Errorf("%s: the connection stayed open (%v)", what, err)
	}
}

func TestWhoBringsNoGoodHeaderIsSentAway(t *testing.T) {
	l := open(t, nil)
	l.serveAll(program(t, "s1", photos, nil))
	for what, h := range map[string]string{
		"nonsense": "hello\n", "no device": `{"service":"s1","from":"100.64.0.9"}` + "\n", "no address": `{"service":"s1","device":"d"}` + "\n",
		"no such service": header("s9", "d"), "too long": strings.Repeat("x", headerLimit+1),
	} {
		closedSoon(t, l.bring(h), what)
	}
	other := open(t, func(c *Config) { c.NodeUID = os.Getuid() + 1 })
	other.serveAll(program(t, "s1", photos, nil))
	closedSoon(t, other.bring(header("s1", "d")), "another user")
}

func TestOneDeviceCannotUseTheDoorUp(t *testing.T) {
	l := open(t, nil)
	l.serveAll(program(t, "s1", photos, func(http.ResponseWriter, *http.Request) {}))
	var held []net.Conn
	for range perDevice {
		held = append(held, l.bring(header("s1", "greedy")))
	}
	count := func() int {
		l.Door.mu.Lock()
		defer l.Door.mu.Unlock()
		return l.open["greedy"]
	}
	wait := func(want int) {
		t.Helper()
		for range 200 {
			if count() == want {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatalf("%d connections counted, want %d", count(), want)
	}
	wait(perDevice)
	closedSoon(t, l.bring(header("s1", "greedy")), "one too many")
	if a, _ := ask(t, l.browser("s1", true), "GET", "https://"+photos+"/", nil); a.StatusCode != 200 {
		t.Errorf("another device: %d", a.StatusCode)
	}
	for _, c := range held {
		_ = c.Close()
	}
	wait(0)
}

func TestCheck(t *testing.T) {
	key := strings.Repeat("a", 64)
	closed := []netip.AddrPort{netip.MustParseAddrPort("127.0.0.1:5000"), netip.MustParseAddrPort("192.168.1.160:0")}
	for _, c := range []struct {
		name, scheme, at string
		keys             []string
		ok               bool
	}{
		{photos, "http", "127.0.0.1:2283", nil, true},
		{photos, "http", "192.168.1.50:80", nil, true},
		{photos, "https", "192.168.1.50:8443", []string{key}, true},
		{photos, "https", "203.0.113.7:443", []string{key}, true},
		{photos, "http", "[fd12:3456::1]:80", nil, true},
		{photos, "http", "203.0.113.7:80", nil, false},
		{photos, "https", "192.168.1.50:8443", nil, true}, // closed until somebody accepts its key
		{photos, "https", "192.168.1.50:8443", []string{key, key, key}, false},
		{photos, "https", "192.168.1.50:8443", []string{"zz"}, false},
		{photos, "http", "192.168.1.50:80", []string{key}, false},
		{photos, "http", "127.0.0.1:5000", nil, false},
		{photos, "http", "127.0.0.9:5000", nil, false},
		{photos, "http", "[::1]:5000", nil, false},
		{photos, "http", "[::1]:8080", nil, false},
		{photos, "http", "[::ffff:127.0.0.1]:5000", nil, false},
		{photos, "https", "192.168.1.160:9999", []string{key}, false},
		{photos, "http", "100.64.0.3:80", nil, false},
		{photos, "http", "[::ffff:100.64.0.3]:80", nil, false},
		{photos, "https", "169.254.169.254:443", []string{key}, false},
		{photos, "http", "0.0.0.0:80", nil, false},
		{photos, "http", "192.168.1.50:445", nil, false},
		{photos, "http", "192.168.1.50:0", nil, false},
		{photos, "ftp", "192.168.1.50:21", nil, false},
		{"Photos.home.example.org", "http", "127.0.0.1:80", nil, false},
		{"photos", "http", "127.0.0.1:80", nil, false},
		{"*.example.org", "http", "127.0.0.1:80", nil, false},
	} {
		s := Service{ID: "s", Name: c.name, Target: Target{Scheme: c.scheme, Address: netip.MustParseAddrPort(c.at), Keys: c.keys}}
		if err := s.Check(closed); (err == nil) != c.ok {
			b, _ := json.Marshal(s)
			t.Errorf("%s: %v", b, err)
		}
	}
	l := New(Config{Logf: t.Logf})
	good := Service{ID: "a", Name: photos, Target: Target{Scheme: "http", Address: netip.MustParseAddrPort("127.0.0.1:80")}}
	twin := good
	twin.ID = "b"
	if err := l.SetServices([]Service{good, twin, {ID: "c"}}); err == nil || len(*l.pages.Load()) != 1 {
		t.Errorf("%v, %d pages", err, len(*l.pages.Load()))
	}
}

// passing is what the system answers when the program has too many files open.
type passing struct{}

func (passing) Error() string   { return "too many open files" }
func (passing) Temporary() bool { return true }

type stumbling struct {
	net.Listener
	falls atomic.Int32
}

func (s *stumbling) Accept() (net.Conn, error) {
	if s.falls.Add(-1) >= 0 {
		return nil, passing{}
	}
	return s.Listener.Accept()
}

func TestTheDoorOutlivesAMomentWithoutFiles(t *testing.T) {
	from, err := net.Listen("unix", filepath.Join(t.TempDir(), "door"))
	if err != nil {
		t.Fatal(err)
	}
	s := &stumbling{Listener: from}
	s.falls.Store(3)
	d := New(Config{NodeUID: os.Getuid(), Logf: t.Logf})
	ctx, stop := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- d.Serve(ctx, s) }()
	select {
	case err := <-done:
		t.Fatalf("the door closed for good: %v", err)
	case <-time.After(300 * time.Millisecond):
	}
	if s.falls.Load() >= 0 {
		t.Error("the door did not go back to its listener")
	}
	stop()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}
