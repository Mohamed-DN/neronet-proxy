package door

import (
	"bufio"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptrace"
	"net/textproto"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// newLink is a link and its secret, as the one who made it sends it.
func newLink(id string, s Service, until time.Time) (Link, string) {
	secret := sha256.Sum256([]byte("secret of " + id))
	sum := sha256.Sum256(secret[:])
	return Link{ID: id, Service: s.ID, Name: s.Name, SecretSHA256: hex.EncodeToString(sum[:]), EndsAt: until.UTC().Truncate(time.Second)},
		base64.RawURLEncoding.EncodeToString(secret[:])
}

func outside(service string) string {
	return `{"service":"` + service + `","device":"","from":"100.64.0.77","entrance":true}` + "\n"
}

// outsider is a browser on the internet, which the entrance brings to one page.
func (l *lab) outsider(service string, http2 bool) *http.Client {
	jar, _ := cookiejar.New(nil)
	c := l.browser(service, http2)
	c.Jar = jar
	c.Transport.(*http.Transport).DialContext = func(context.Context, string, string) (net.Conn, error) {
		return l.bring(outside(service)), nil
	}
	l.t.Cleanup(c.CloseIdleConnections)
	return c
}

func send(t *testing.T, c *http.Client, name, secret string, set ...string) *http.Response {
	t.Helper()
	r, err := http.NewRequest("POST", "https://"+name+linkPath, strings.NewReader(secret))
	if err != nil {
		t.Fatal(err)
	}
	r.Header.Set("Origin", "https://"+name)
	for i := 0; i < len(set); i += 2 {
		r.Header.Set(set[i], set[i+1])
	}
	a, err := c.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	_ = a.Body.Close()
	return a
}

func (l *lab) setLinks(links ...Link) {
	l.t.Helper()
	if err := l.SetLinks(links); err != nil {
		l.t.Fatal(err)
	}
}

func TestNobodyFromOutsideGetsAnythingWithoutALink(t *testing.T) {
	for _, http2 := range []bool{false, true} {
		l := open(t, nil)
		var asked atomic.Int32
		page := program(t, "s1", photos, func(w http.ResponseWriter, _ *http.Request) {
			asked.Add(1)
			_, _ = io.WriteString(w, "a marker of the page")
		})
		l.serveAll(page)
		closedSoon(t, l.bring(outside("s1")), "a page without a link")
		link, _ := newLink("l1", page, time.Now().Add(time.Hour))
		l.setLinks(link)
		c := l.outsider("s1", http2)
		forged := strings.Join([]string{"l1", "x", newSessions("", t.Logf).proof(link, "x")}, ".")
		for path, set := range map[string]map[string]string{
			"/": nil, "/a": {"Cookie": linkCookie + "="}, "/b": {"Cookie": linkCookie + "=l1..; " + linkCookie + "=l1"},
			"/c": {"Cookie": linkCookie + "=" + forged}, "/.neronet": nil, "/.neronet/links": nil, "/%2eneronet/x": nil,
			"/ws": {"Connection": "Upgrade", "Upgrade": "websocket", "Origin": "https://" + photos},
		} {
			if http2 && path == "/ws" {
				continue
			}
			a, body := ask(t, c, "GET", "https://"+photos+path, set)
			if a.StatusCode != 403 && a.StatusCode != 404 || strings.Contains(body, "marker") || strings.Contains(body, photos) || strings.Contains(body, "s1") {
				t.Errorf("%s: %d %q", path, a.StatusCode, body)
			}
			if !strings.Contains(body, "Link expired or incomplete") || a.Header.Get("Cache-Control") != "no-store" || a.Header.Get("X-Robots-Tag") == "" {
				t.Errorf("%s: %v %q", path, a.Header, body)
			}
		}
		if n := asked.Load(); n != 0 {
			t.Errorf("the program was asked %d times", n)
		}
		if a, body := ask(t, l.browser("s1", http2), "GET", "https://"+photos+"/", nil); a.StatusCode != 200 || body != "a marker of the page" {
			t.Errorf("a device of the network: %d %q", a.StatusCode, body)
		}
		if n := strings.Count(l.logged(), "refused through the entrance"); n != 1 {
			t.Errorf("%d lines for the strangers", n)
		}
	}
	l := open(t, nil)
	page := program(t, "s1", photos, nil)
	l.serveAll(page)
	link, _ := newLink("l1", page, time.Now().Add(time.Hour))
	l.setLinks(link)
	for what, h := range map[string]string{
		"a device and an entrance": strings.Replace(outside("s1"), `"device":""`, `"device":"d"`, 1),
		"without https":            strings.Replace(outside("s1"), `"entrance"`, `"plain":true,"entrance"`, 1),
	} {
		closedSoon(t, l.bring(h), what)
	}
}

func TestALinkOpensItsPage(t *testing.T) {
	for _, http2 := range []bool{false, true} {
		l := open(t, nil)
		got := make(chan http.Header, 10)
		page := program(t, "s1", photos, func(w http.ResponseWriter, r *http.Request) {
			got <- r.Header.Clone()
			w.Header().Add("Set-Cookie", linkCookie+"=stolen; Path=/; Secure")
			w.Header().Add("Set-Cookie", "="+linkCookie+"=stolen")
			w.Header().Add("Set-Cookie", "session=2")
			_, _ = io.WriteString(w, "hello")
		})
		other := program(t, "s2", notes, nil)
		l.serveAll(page, other)
		link, secret := newLink("l1", page, time.Now().Add(time.Hour))
		second, wrong := newLink("l2", other, time.Now().Add(time.Hour))
		l.setLinks(link, second)
		c := l.outsider("s1", http2)

		a, body := ask(t, c, "GET", "https://"+photos+linkPath, map[string]string{"Accept-Language": "it-IT,it;q=0.9"})
		if a.StatusCode != 200 || !strings.Contains(body, linkScript) || !strings.Contains(body, linkStyle) || !strings.Contains(body, "Apertura in corso") ||
			strings.Contains(body, photos) || strings.Contains(body, "http") {
			t.Errorf("the page of the door: %d %q", a.StatusCode, body)
		}
		if p := a.Header.Get("Content-Security-Policy"); strings.Contains(p, "unsafe") || !strings.Contains(p, "default-src 'none'") ||
			a.Header.Get("Referrer-Policy") != "no-referrer" || a.Header.Get("Cache-Control") != "no-store" || a.Header.Get("X-Robots-Tag") != "noindex, nofollow" {
			t.Errorf("%v", a.Header)
		}
		for what, a := range map[string]*http.Response{
			"another secret":      send(t, c, photos, wrong),
			"none":                send(t, c, photos, ""),
			"a longer one":        send(t, c, photos, secret+strings.Repeat("A", 200)),
			"from another page":   send(t, c, photos, secret, "Origin", "https://"+notes),
			"from the same site":  send(t, c, photos, secret, "Sec-Fetch-Site", "same-site"),
			"at the other's page": send(t, l.outsider("s2", http2), notes, secret),
		} {
			if a.StatusCode != 403 || len(a.Cookies()) > 0 {
				t.Errorf("%s: %d %v", what, a.StatusCode, a.Cookies())
			}
		}
		a = send(t, c, photos, secret)
		if a.StatusCode != 204 || len(a.Cookies()) != 1 {
			t.Fatalf("the link: %d %v", a.StatusCode, a.Header)
		}
		k := a.Cookies()[0]
		if k.Name != linkCookie || !k.Secure || !k.HttpOnly || k.SameSite != http.SameSiteLaxMode || k.Path != "/" || k.Domain != "" ||
			k.Expires.After(link.EndsAt) || k.MaxAge > 3600 || k.MaxAge < 3500 || strings.Contains(k.Value, secret) || strings.Contains(k.Value, link.SecretSHA256) {
			t.Errorf("the cookie: %v", k)
		}
		a, body = ask(t, c, "GET", "https://"+photos+"/album", map[string]string{"X-Forwarded-For": "192.168.1.7", "X-Real-Ip": "192.168.1.7", "Remote-User": "owner"})
		if a.StatusCode != 200 || body != "hello" || (a.ProtoMajor == 2) != http2 {
			t.Fatalf("with the link: %d %q", a.StatusCode, body)
		}
		if set := a.Header["Set-Cookie"]; !slices.Equal(set, []string{"session=2"}) {
			t.Errorf("the program set %q", set)
		}
		h := <-got
		if h.Get("X-Forwarded-For") != "192.0.2.1" || strings.Contains(strings.Join(h["Cookie"], ";"), "neronet") {
			t.Errorf("the program is told %v", h)
		}
		for name, v := range h {
			if s := strings.Join(v, " "); strings.Contains(s, "100.64") || strings.Contains(s, "192.168") || strings.Contains(s, "owner") || strings.Contains(s, "l1") {
				t.Errorf("the program is told %s: %q", name, v)
			}
		}
		_, _ = ask(t, c, "GET", "https://"+photos+"/album", map[string]string{"Cookie": "a=1; " + linkCookie + "=" + k.Value + "; b=2"})
		if h := <-got; h.Get("Cookie") != "a=1; b=2" && !strings.HasPrefix(h.Get("Cookie"), "a=1; b=2; session=2") {
			t.Errorf("cookies of the program: %q", h["Cookie"])
		}
		// The session of one page is nothing at another.
		if a, _ := ask(t, l.outsider("s2", http2), "GET", "https://"+notes+"/", map[string]string{"Cookie": linkCookie + "=" + k.Value}); a.StatusCode != 403 {
			t.Errorf("at another page: %d", a.StatusCode)
		}
		if out := l.logged(); !strings.Contains(out, "service s1 link l1: 200") || strings.Contains(out, secret) || strings.Contains(out, k.Value) || strings.Contains(out, "album") {
			t.Errorf("log: %q", out)
		}
		if u := l.uses(); len(u) != 1 || u[0].ID != "l1" || time.Since(u[0].At) > time.Minute {
			t.Errorf("uses: %v", u)
		}

		// A device of the network that opens the link goes to the page as itself.
		d := l.browser("s1", http2)
		if a := send(t, d, photos, "whatever"); a.StatusCode != 204 || len(a.Cookies()) > 0 {
			t.Errorf("a device with a link: %d %v", a.StatusCode, a.Cookies())
		}
	}
}

// The names of the pages and the links come in two files, and a page can get another name in between.
func TestALinkIsForTheNameItWasMadeFor(t *testing.T) {
	l := open(t, nil)
	page := program(t, "s1", photos, nil)
	link, secret := newLink("l1", page, time.Now().Add(time.Hour))
	link.Name = notes
	l.serveAll(page)
	l.setLinks(link)
	if a := send(t, l.outsider("s1", false), photos, secret); a.StatusCode != 403 || len(a.Cookies()) > 0 {
		t.Errorf("its secret: %d %v", a.StatusCode, a.Cookies())
	}
	value, err := l.sessions.start(link)
	if err != nil {
		t.Fatal(err)
	}
	if a, _ := ask(t, l.outsider("s1", false), "GET", "https://"+photos+"/", map[string]string{"Cookie": linkCookie + "=" + value}); a.StatusCode != 403 {
		t.Errorf("its session: %d", a.StatusCode)
	}
}

// echo is a program with a WebSocket.
func echo(t *testing.T) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Upgrade") == "" {
			return
		}
		c, rw, err := http.NewResponseController(w).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		defer func() { _ = c.Close() }()
		_, _ = io.WriteString(c, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
		for {
			line, err := rw.ReadString('\n')
			if err != nil {
				return
			}
			_, _ = io.WriteString(c, "you said "+line)
		}
	}
}

func TestWhatALinkOpenedEndsWithIt(t *testing.T) {
	l := open(t, nil)
	page := program(t, "s1", photos, echo(t))
	l.serveAll(page)
	end := time.Now().Add(time.Hour)
	first, one := newLink("l1", page, end)
	second, two := newLink("l2", page, end)
	l.setLinks(first, second)
	cookie := func(secret string) string {
		a := send(t, l.outsider("s1", false), photos, secret)
		if a.StatusCode != 204 {
			t.Fatalf("%d", a.StatusCode)
		}
		return linkCookie + "=" + a.Cookies()[0].Value
	}
	socket := func(header, cookie string) func() bool {
		c := tls.Client(l.bring(header), &tls.Config{RootCAs: l.roots, ServerName: photos})
		_, _ = io.WriteString(c, "GET /ws HTTP/1.1\r\nHost: "+photos+"\r\nOrigin: https://"+photos+"\r\nCookie: "+cookie+"\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
		read := bufio.NewReader(c)
		if a, err := http.ReadResponse(read, nil); err != nil || a.StatusCode != http.StatusSwitchingProtocols {
			t.Fatalf("%v %v", a, err)
		}
		return func() bool {
			_ = c.SetDeadline(time.Now().Add(3 * time.Second))
			_, _ = io.WriteString(c, "hi\n")
			line, _ := read.ReadString('\n')
			return line == "you said hi\n"
		}
	}
	a, b, home := socket(outside("s1"), cookie(one)), socket(outside("s1"), cookie(two)), socket(header("s1", "phone"), "x=1")
	if !a() || !b() || !home() {
		t.Fatal("a WebSocket does not go through")
	}
	third, _ := newLink("l3", page, end)
	l.setLinks(first, second, third)
	if !a() || !b() || !home() {
		t.Error("a new link closed somebody")
	}
	l.setLinks(second, third)
	if a() {
		t.Error("a WebSocket outlived its link")
	}
	if !b() || !home() {
		t.Error("a link that was taken back closed others")
	}
	// The end comes by itself.
	short, three := newLink("l4", page, time.Now().Add(3*time.Second))
	l.setLinks(second, short)
	kept := cookie(three)
	c := socket(outside("s1"), kept)
	if !c() {
		t.Fatal("no WebSocket")
	}
	time.Sleep(time.Until(short.EndsAt) + 20*time.Millisecond)
	if a, _ := ask(t, l.outsider("s1", false), "GET", "https://"+photos+"/", map[string]string{"Cookie": kept}); a.StatusCode != 403 {
		t.Errorf("after the end: %d", a.StatusCode)
	}
	if a := send(t, l.outsider("s1", false), photos, three); a.StatusCode != 403 {
		t.Errorf("opened after the end: %d", a.StatusCode)
	}
	l.endLinks() // Files.Follow does, every few seconds
	if c() {
		t.Error("a WebSocket outlived the end of its link")
	}
	if !b() || !home() {
		t.Error("an end closed others")
	}
}

func TestALinkOpensOnThreeBrowsersAlsoOverRestarts(t *testing.T) {
	dir := t.TempDir()
	page := program(t, "s1", photos, func(http.ResponseWriter, *http.Request) {})
	link, secret := newLink("l1", page, time.Now().Add(time.Hour))
	start := func(dir string) *lab {
		l := open(t, func(c *Config) { c.Sessions = dir })
		l.serveAll(page)
		l.setLinks(link)
		return l
	}
	with := func(l *lab, cookie string) int {
		a, _ := ask(t, l.outsider("s1", true), "GET", "https://"+photos+"/", map[string]string{"Cookie": cookie})
		return a.StatusCode
	}
	l := start(dir)
	if _, err := os.Stat(filepath.Join(dir, sessionsFile)); err == nil {
		t.Error("a file was made before a link was opened")
	}
	first := l.outsider("s1", true)
	a := send(t, first, photos, secret)
	cookie := linkCookie + "=" + a.Cookies()[0].Value
	for range 4 {
		if a := send(t, first, photos, secret); a.StatusCode != 204 || len(a.Cookies()) > 0 {
			t.Errorf("the same browser again: %d", a.StatusCode)
		}
	}
	if a := send(t, l.outsider("s1", true), photos, secret); a.StatusCode != 204 {
		t.Errorf("a second browser: %d", a.StatusCode)
	}

	l = start(dir)
	if got := with(l, cookie); got != 200 {
		t.Errorf("after a restart the browser has to open its link again: %d", got)
	}
	if a := send(t, l.outsider("s1", true), photos, secret); a.StatusCode != 204 {
		t.Errorf("a third: %d", a.StatusCode)
	}
	// The list is empty for a moment when the node starts. The numbers stay.
	l.setLinks()
	l.setLinks(link)
	if a := send(t, l.outsider("s1", true), photos, secret); a.StatusCode != 409 || len(a.Cookies()) > 0 {
		t.Errorf("a fourth: %d", a.StatusCode)
	}
	if is, err := os.Stat(filepath.Join(dir, sessionsFile)); err != nil || is.Mode().Perm() != 0o600 {
		t.Errorf("%v %v", is, err)
	}
	raw, _ := os.ReadFile(filepath.Join(dir, sessionsFile))
	if strings.Contains(string(raw), secret) || strings.Contains(string(raw), link.SecretSHA256) {
		t.Error("the file has the secret")
	}

	// A link with another end is another one, whatever the id.
	changed := link
	changed.EndsAt = link.EndsAt.Add(time.Hour)
	l.setLinks(changed)
	if got := with(l, cookie); got != 403 {
		t.Errorf("a changed link: %d", got)
	}

	// With the numbers go the sessions.
	put(t, filepath.Join(dir, sessionsFile), []byte("{"))
	l = start(dir)
	if got := with(l, cookie); got != 403 {
		t.Errorf("a session outlived the file: %d", got)
	}
	if a := send(t, l.outsider("s1", true), photos, secret); a.StatusCode != 204 {
		t.Errorf("after the file was lost: %d", a.StatusCode)
	}

	// Without a place to write, a link works until the door ends.
	l = start(filepath.Join(dir, "nowhere"))
	if a := send(t, l.outsider("s1", true), photos, secret); a.StatusCode != 204 {
		t.Errorf("without a directory: %d", a.StatusCode)
	}
	// But not once there is a file with a smaller number.
	gone := t.TempDir()
	l = start(gone)
	if a := send(t, l.outsider("s1", true), photos, secret); a.StatusCode != 204 {
		t.Fatal("not opened")
	}
	if err := os.RemoveAll(gone); err != nil {
		t.Fatal(err)
	}
	if a := send(t, l.outsider("s1", true), photos, secret); a.StatusCode != 503 || len(a.Cookies()) > 0 {
		t.Errorf("a browser that could not be counted: %d", a.StatusCode)
	}
}

func TestVisitorsFromOutsideHavePlacesOfTheirOwn(t *testing.T) {
	l := open(t, nil)
	page := program(t, "s1", photos, func(http.ResponseWriter, *http.Request) {})
	l.serveAll(page)
	link, secret := newLink("l1", page, time.Now().Add(time.Hour))
	l.setLinks(link)
	places := func(want int) bool {
		for range 300 {
			l.Door.mu.Lock()
			n := l.outside
			l.Door.mu.Unlock()
			if n == want {
				return true
			}
			time.Sleep(10 * time.Millisecond)
		}
		return false
	}
	in := l.outsider("s1", true)
	if a := send(t, in, photos, secret); a.StatusCode != 204 {
		t.Fatal(a.StatusCode)
	}
	_, _ = ask(t, in, "GET", "https://"+photos+"/", nil)
	first := l.bring(outside("s1"))
	if !places(2) {
		t.Fatal("the first stranger is not here")
	}
	for range maxStrangers - 1 {
		l.bring(outside("s1"))
	}
	if !places(1 + maxStrangers) {
		t.Fatal("not all are here")
	}
	last := l.outsider("s1", true)
	if a := send(t, last, photos, secret); a.StatusCode != 204 {
		t.Errorf("somebody with a link while the strangers have all places: %d", a.StatusCode)
	}
	closedSoon(t, first, "who came first and showed nothing")
	if a, _ := ask(t, l.browser("s1", true), "GET", "https://"+photos+"/", nil); a.StatusCode != 200 {
		t.Errorf("a device while the entrance is full: %d", a.StatusCode)
	}
	// Those who show no link go after a while.
	l.Door.mu.Lock()
	for v := range l.here {
		v.came = v.came.Add(-strangerStays)
	}
	l.Door.mu.Unlock()
	l.endLinks()
	if !places(1) {
		t.Error("strangers stay")
	}
	// Those who have shown their link give nobody their place.
	l.Door.mu.Lock()
	for v := range l.here {
		for range maxOutside - 1 {
			other := &visitor{visit: v.visit, links: v.links}
			other.left, other.Conn = func() {}, v.Conn
			l.here[other], l.outside = struct{}{}, l.outside+1
		}
		break
	}
	l.Door.mu.Unlock()
	closedSoon(t, l.bring(outside("s1")), "one too many")
	if a, _ := ask(t, in, "GET", "https://"+photos+"/", nil); a.StatusCode != 200 {
		t.Errorf("who has a link: %d", a.StatusCode)
	}
}

func TestAStrangerMakesTheDoorWaitForOneSecretAtATime(t *testing.T) {
	l := open(t, nil)
	page := program(t, "s1", photos, nil)
	l.serveAll(page)
	link, secret := newLink("l1", page, time.Now().Add(time.Hour))
	l.setLinks(link)
	c := l.outsider("s1", true)
	post := func(body io.Reader, length int64) int {
		r, _ := http.NewRequest("POST", "https://"+photos+linkPath, body)
		r.ContentLength = length
		a, err := c.Do(r)
		if err != nil {
			t.Error(err)
			return 0
		}
		_ = a.Body.Close()
		return a.StatusCode
	}
	slow, rest := io.Pipe()
	first := make(chan int, 1)
	go func() { first <- post(slow, secretText) }()
	_, _ = rest.Write([]byte(secret[:20]))
	busy := func() (yes bool) {
		l.Door.mu.Lock()
		defer l.Door.mu.Unlock()
		for v := range l.here {
			yes = yes || v.opening.Load()
		}
		return yes
	}
	for i := 0; !busy(); i++ {
		if i > 500 {
			t.Fatal("nobody waits for the first secret")
		}
		time.Sleep(10 * time.Millisecond)
	}
	for what, got := range map[string]int{
		"another beside it": post(strings.NewReader(secret), secretText) - http.StatusTooManyRequests,
		"a longer text":     post(strings.NewReader(secret+"x"), secretText+1) - http.StatusForbidden,
		"without a length":  post(io.MultiReader(strings.NewReader(secret)), -1) - http.StatusForbidden,
	} {
		if got != 0 {
			t.Errorf("%s: off by %d", what, got)
		}
	}
	_, _ = rest.Write([]byte(secret[20:]))
	_ = rest.Close()
	if got := <-first; got != 204 {
		t.Errorf("the first: %d", got)
	}
}

func TestWhatAPageCannotLeaveWithAVisitorFromOutside(t *testing.T) {
	l := open(t, nil)
	page := program(t, "s1", photos, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/worker.js":
			_, _ = io.WriteString(w, "a script")
		case "/early":
			w.Header().Set("Set-Cookie", linkCookie+"=x; Path=/; Secure")
			w.Header().Set("Link", "</a.css>; rel=preload")
			w.WriteHeader(http.StatusEarlyHints)
			w.Header().Del("Set-Cookie")
		case "/console":
			w.Header().Set(ownConsole, "1")
			_, _ = io.WriteString(w, "the console")
		}
	})
	l.serveAll(page)
	link, secret := newLink("l1", page, time.Now().Add(time.Hour))
	l.setLinks(link)
	guest, home := l.outsider("s1", true), l.browser("s1", true)
	if a := send(t, guest, photos, secret); a.StatusCode != 204 {
		t.Fatal(a.StatusCode)
	}
	script := map[string]string{"Service-Worker": "script"}
	if a, body := ask(t, guest, "GET", "https://"+photos+"/worker.js", script); a.StatusCode != 404 || strings.Contains(body, "a script") {
		t.Errorf("a script that stays: %d %q", a.StatusCode, body)
	}
	if a, _ := ask(t, home, "GET", "https://"+photos+"/worker.js", script); a.StatusCode != 200 {
		t.Errorf("the same for a device: %d", a.StatusCode)
	}
	if a, body := ask(t, guest, "GET", "https://"+photos+"/console", nil); a.StatusCode != 403 || strings.Contains(body, "the console") {
		t.Errorf("the console: %d %q", a.StatusCode, body)
	}
	if a, body := ask(t, home, "GET", "https://"+photos+"/console", nil); a.StatusCode != 200 || body != "the console" {
		t.Errorf("the console for a device: %d %q", a.StatusCode, body)
	}
	early := make(chan textproto.MIMEHeader, 1)
	r, _ := http.NewRequest("GET", "https://"+photos+"/early", nil)
	r = r.WithContext(httptrace.WithClientTrace(context.Background(), &httptrace.ClientTrace{Got1xxResponse: func(_ int, h textproto.MIMEHeader) error {
		early <- h
		return nil
	}}))
	a, err := guest.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	_ = a.Body.Close()
	if h := <-early; h.Get("Link") == "" || h.Get("Set-Cookie") != "" {
		t.Errorf("before the answer: %v", h)
	}
}

func TestWrongSecretsEndTheConnection(t *testing.T) {
	l := open(t, nil)
	page := program(t, "s1", photos, nil)
	l.serveAll(page)
	link, secret := newLink("l1", page, time.Now().Add(time.Hour))
	_, wrong := newLink("l2", page, time.Now().Add(time.Hour))
	l.setLinks(link)
	c := l.outsider("s1", false)
	for i := range maxWrong {
		if a := send(t, c, photos, wrong); a.StatusCode != 403 || a.Close != (i == maxWrong-1) {
			t.Errorf("wrong secret %d: %d, closes: %v", i, a.StatusCode, a.Close)
		}
	}
	if a := send(t, c, photos, secret); a.StatusCode != 204 {
		t.Errorf("the right one afterwards: %d", a.StatusCode)
	}
}

func TestTheDoorFollowsItsLinks(t *testing.T) {
	dir := t.TempDir()
	f := &Files{Links: filepath.Join(dir, LinksFile), Logf: t.Logf}
	d := New(Config{Certificate: f.Get, Logf: t.Logf})
	page := Service{ID: "s1", Name: photos}
	link, _ := newLink("l1", page, time.Now().Add(time.Hour))
	bad := link
	bad.ID, bad.SecretSHA256 = "l2", "x"
	good, _ := json.Marshal([]Link{link, bad})
	for _, c := range []struct {
		what, file string
		want       int
		fails      bool
	}{
		{"a list, with one that is none", string(good), 1, false},
		{"the same", string(good), 1, false},
		{"half of it", string(good[:40]), 0, true},
		{"the whole again", string(good), 1, false},
		{"a field nobody knows", strings.Replace(string(good), `"id"`, `"until":1,"id"`, 1), 0, true},
		{"the whole again", string(good), 1, false},
		{"none", "[]", 0, false},
	} {
		put(t, f.Links, []byte(c.file))
		if err := f.loadLinks(d); (err != nil) != c.fails || len(d.links) != c.want {
			t.Errorf("%s: %d links, %v", c.what, len(d.links), err)
		}
	}
	put(t, f.Links, good)
	_ = f.loadLinks(d)
	if err := os.Remove(f.Links); err != nil {
		t.Fatal(err)
	}
	if err := f.loadLinks(d); err != nil || len(d.links) != 0 {
		t.Errorf("without a file: %d links, %v", len(d.links), err)
	}
}

func TestTheNodeAsksWhenLinksWereUsed(t *testing.T) {
	l := open(t, nil)
	at := time.Now().Add(-time.Hour)
	l.Door.mu.Lock()
	l.used["l1"] = at
	l.Door.mu.Unlock()
	var got []LinkUse
	if err := json.NewDecoder(l.bring(`{"uses":true}` + "\n")).Decode(&got); err != nil || len(got) != 1 || got[0].ID != "l1" || !got[0].At.Equal(at) {
		t.Errorf("%v %v", got, err)
	}
}

func FuzzCookiesWithoutTheLink(f *testing.F) {
	for _, s := range []string{"a=1; b=2", linkCookie + "=x", " " + linkCookie + " =x;a", "=" + linkCookie + "=x", "a;;" + strings.ToUpper(linkCookie) + ";", "==" + linkCookie} {
		f.Add(s)
	}
	f.Fuzz(func(t *testing.T, s string) {
		out := withoutLink(s)
		r := http.Request{Header: http.Header{"Cookie": {out}}}
		if len(r.CookiesNamed(linkCookie)) > 0 {
			t.Errorf("%q leaves %q", s, out)
		}
		for part := range strings.SplitSeq(out, ";") {
			if isLinkCookie(part) {
				t.Errorf("%q leaves %q", s, out)
			}
		}
	})
}
