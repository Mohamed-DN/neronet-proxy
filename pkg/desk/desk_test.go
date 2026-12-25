package desk

import (
	"bufio"
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// fakeNode answers on a whois socket like the node does; say replaces the table.
type fakeNode struct {
	mu     sync.Mutex
	seq    int
	table  string
	shares string // what the console says of this screen
	stale  bool
	mute   bool // keeps the connection and says nothing more
	conns  []net.Conn
}

const anna = `{"addresses":["127.0.0.2"],"node_id":"dev-anna","public_key":"k1","kind":"person","person_id":"usr-7"}`

func startNode(t *testing.T, table string) (*fakeNode, string) {
	n := &fakeNode{seq: 1, table: table}
	path := filepath.Join(t.TempDir(), "w")
	ln, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close(); n.hangUp() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			n.mu.Lock()
			n.conns = append(n.conns, c)
			n.mu.Unlock()
			go n.answer(c)
		}
	}()
	return n, path
}

func (n *fakeNode) answer(c net.Conn) {
	if line, _ := bufio.NewReader(c).ReadString('\n'); line != "{\"v\":1,\"cmd\":\"watch\"}\n" {
		c.Close()
		return
	}
	has := 0
	for {
		n.mu.Lock()
		line := fmt.Sprintf(`{"v":1,"type":"alive","boot":"b","seq":%d,"stale":%v}`, n.seq, n.stale)
		if n.seq != has {
			line = fmt.Sprintf(`{"v":1,"type":"table","boot":"b","seq":%d,"stale":%v,"devices":[%s],"screen":%s}`, n.seq, n.stale, n.table, cmp.Or(n.shares, "null"))
			has = n.seq
		}
		mute := n.mute
		n.mu.Unlock()
		if !mute {
			if _, err := io.WriteString(c, line+"\n"); err != nil {
				return
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func (n *fakeNode) say(table string, stale bool) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.seq, n.table, n.stale = n.seq+1, table, stale
}

func (n *fakeNode) share(people string) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.seq, n.shares = n.seq+1, `{"name":"laptop.casa.nero","people":[`+people+`],"devices":[{"id":"dev-anna","name":"Anna's phone"}]}`
}

func (n *fakeNode) hangUp() {
	n.mu.Lock()
	defer n.mu.Unlock()
	for _, c := range n.conns {
		c.Close()
	}
}

// fakeScreen is a screen server that keeps what it is sent.
type fakeScreen struct {
	mu    sync.Mutex
	got   bytes.Buffer
	flood bool // sends pictures without end
	gone  chan struct{}
}

func startScreen(t *testing.T) (*fakeScreen, string) {
	path := filepath.Join(t.TempDir(), "s")
	ln, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	s := &fakeScreen{gone: make(chan struct{}, 8)}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer func() { c.Close(); s.gone <- struct{}{} }()
				hello := make([]byte, 13)
				_, _ = c.Write([]byte("RFB 003.008\n\x01\x01"))
				_, _ = io.ReadFull(c, hello)
				_, _ = c.Write([]byte{0, 0, 0, 0})
				buf := make([]byte, 1024)
				for first := true; ; first = false {
					k, err := c.Read(buf)
					if err != nil {
						return
					}
					s.mu.Lock()
					s.got.Write(buf[:k])
					s.mu.Unlock()
					if first {
						_, _ = c.Write(serverInit)
						if s.flood {
							go func() {
								picture := append(be(0, 0, uint16(1), rect(512, 512, encRaw)), make([]byte, 512*512*4)...)
								for {
									if _, err := c.Write(picture); err != nil {
										return
									}
								}
							}()
						}
					}
				}
			}()
		}
	}()
	return s, path
}

func (s *fakeScreen) has(b []byte) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return bytes.Contains(s.got.Bytes(), b)
}

type fakeDesk struct {
	answer Answer
	err    error
	hold   bool // never answers
	asked  chan string
	end    chan struct{}
	told   chan string
	window error // the window of a visit cannot be opened
}

func (d *fakeDesk) Ask(ctx context.Context, name, device string, _ bool) (Answer, error) {
	d.asked <- name + " " + device
	if d.hold {
		<-ctx.Done()
		return Control, ctx.Err()
	}
	return d.answer, d.err
}

func (d *fakeDesk) Show(ctx context.Context, _ string, _ bool) error {
	if d.window != nil {
		return d.window
	}
	select {
	case <-ctx.Done():
	case <-d.end:
	}
	return nil
}

func (d *fakeDesk) Tell(name string) { d.told <- name }

// The visitor's device. This computer's own address does not get in.
var (
	from   = &net.Dialer{LocalAddr: &net.TCPAddr{IP: net.IPv4(127, 0, 0, 2)}}
	client = &http.Client{Transport: &http.Transport{DialContext: from.DialContext, DisableKeepAlives: true}}
)

type lab struct {
	t      *testing.T
	node   *fakeNode
	screen *fakeScreen
	desk   *fakeDesk
	server *server
	addr   string
	stop   context.CancelFunc
	mu     sync.Mutex
	log    bytes.Buffer
}

func (l *lab) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.log.Write(p)
}

func (l *lab) recorded() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.log.String()
}

func start(t *testing.T, change func(*Config)) *lab {
	l := &lab{t: t, desk: &fakeDesk{answer: Control, asked: make(chan string, 8), end: make(chan struct{}), told: make(chan string, 8)}}
	var whoisPath, screenPath string
	l.node, whoisPath = startNode(t, anna)
	l.screen, screenPath = startScreen(t)
	c := Config{Interface: "lo", Port: 1, Whois: whoisPath, Screen: screenPath, Desk: l.desk, Record: l, Logf: t.Logf,
		Names: []string{"Studio.nero"}, People: map[string]Person{"usr-7": {Name: "Anna"}}}
	if change != nil {
		change(&c)
	}
	if err := c.check(); err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	l.addr = ln.Addr().String()
	ctx, cancel := context.WithCancel(context.Background())
	l.stop = cancel
	l.server = &server{Config: c, out: newOutput(c.Record, c.Logf), pauses: make(map[string]pause),
		known: owners{path: c.Owners}}
	go l.server.whois.watch(ctx, c.Whois, t.Logf)
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = l.server.serve(ctx, ln, func() bool { return true })
	}()
	t.Cleanup(func() { cancel(); <-done; l.server.out.flush() })
	l.until("the node's table is known", func() bool {
		l.server.whois.mu.Lock()
		defer l.server.whois.mu.Unlock()
		return !l.server.whois.heard.IsZero()
	})
	return l
}

func (l *lab) until(what string, ok func() bool) {
	l.t.Helper()
	for range 500 {
		if ok() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	l.t.Fatalf("not within 5 s: %s", what)
}

func (l *lab) open(headers ...string) (*websocket.Conn, *http.Response, error) {
	h := http.Header{"Origin": {"http://" + l.addr}}
	for i := 0; i < len(headers); i += 2 {
		h.Set(headers[i], headers[i+1])
	}
	return (&websocket.Dialer{NetDialContext: from.DialContext}).Dial("ws://"+l.addr+"/screen", h)
}

// visit connects and returns the states it was told and, when it was not let in, why.
func (l *lab) get(host string) int {
	l.t.Helper()
	r, _ := http.NewRequest("GET", "http://"+l.addr+"/", nil)
	r.Host = host
	resp, err := client.Do(r)
	if err != nil {
		l.t.Fatal(err)
	}
	resp.Body.Close()
	return resp.StatusCode
}

func (l *lab) visit() (ws *websocket.Conn, states []string, control bool, refused string) {
	l.t.Helper()
	ws, _, err := l.open()
	if err != nil {
		l.t.Fatal(err)
	}
	l.t.Cleanup(func() { ws.Close() })
	for {
		_ = ws.SetReadDeadline(time.Now().Add(5 * time.Second))
		_, msg, err := ws.ReadMessage()
		if err != nil {
			return ws, states, false, closed(err)
		}
		var said struct {
			State   string
			Control bool
		}
		if err := json.Unmarshal(msg, &said); err != nil {
			l.t.Fatalf("%q: %v", msg, err)
		}
		if states = append(states, said.State); said.State == "open" {
			for _, answer := range []string{"RFB 003.008\n", "\x01", "\x01"} {
				_ = ws.WriteMessage(websocket.BinaryMessage, []byte(answer))
			}
			return ws, states, said.Control, ""
		}
	}
}

func closed(err error) string {
	var c *websocket.CloseError
	if errors.As(err, &c) {
		return c.Text
	}
	return err.Error()
}

func ending(ws *websocket.Conn) string {
	for {
		_ = ws.SetReadDeadline(time.Now().Add(10 * time.Second))
		if _, _, err := ws.ReadMessage(); err != nil {
			return closed(err)
		}
	}
}

var typedA = be(4, 1, 0, 0, uint32('a'))

func TestAWindowThatCannotOpenIsNotSomebodyEndingTheVisit(t *testing.T) {
	l := start(t, nil)
	l.desk.window = errors.New("no display")
	ws, _, _, refused := l.visit()
	if refused != "" {
		t.Fatal(refused)
	}
	if why := ending(ws); why != "no-window" {
		t.Errorf("ended as %q", why)
	}
	l.until("the reason is in the record", func() bool { return strings.Contains(l.recorded(), `"reason":"no-window"`) })
	page, err := os.ReadFile("web/desk.js")
	if err != nil {
		t.Fatal(err)
	}
	if n := strings.Count(string(page), "'no-window':"); n != 2 {
		t.Errorf("the page has words for it in %d languages", n)
	}
}

func TestVisitWithAYes(t *testing.T) {
	l := start(t, nil)
	ws, states, control, refused := l.visit()
	if fmt.Sprint(states) != "[waiting open]" || !control || refused != "" {
		t.Fatalf("%v control=%v %q", states, control, refused)
	}
	if q := <-l.desk.asked; q != "Anna dev-anna" {
		t.Errorf("asked about %q", q)
	}
	_ = ws.WriteMessage(websocket.BinaryMessage, typedA)
	l.until("the key arrives", func() bool { return l.screen.has(typedA) })

	if _, _, _, second := l.visit(); second != refusedBusy {
		t.Errorf("a second visit: %q", second)
	}
	close(l.desk.end)
	if why := ending(ws); why != endedHere {
		t.Errorf("ended as %q", why)
	}
	l.until("the held key is let go", func() bool { return l.screen.has(be(4, 0, 0, 0, uint32('a'))) })
	<-l.screen.gone
	l.until("the end is in the record", func() bool { return strings.Contains(l.recorded(), `"event":"ended"`) })
	for _, want := range []string{`"event":"asked"`, `"event":"opened","person":"usr-7","device":"dev-anna","address":"127.0.0.2","control":true`, `"event":"ended","reason":"ended-here"`} {
		if !strings.Contains(l.recorded(), want) {
			t.Errorf("%s is not in the record:\n%s", want, l.recorded())
		}
	}
}

func TestAnswers(t *testing.T) {
	for name, c := range map[string]struct {
		change  func(*lab, *Config)
		control bool
		refused string
	}{
		"watch":            {change: func(l *lab, _ *Config) { l.desk.answer = Watch }},
		"no":               {change: func(l *lab, _ *Config) { l.desk.answer = No }, refused: refusedNo},
		"no window":        {change: func(l *lab, _ *Config) { l.desk.err = errors.New("no display") }, refused: refusedNo},
		"computer: watch":  {change: func(l *lab, _ *Config) { l.server.WatchOnly = true }},
		"nobody's guest":   {change: func(l *lab, _ *Config) { l.server.People = map[string]Person{"usr-8": {Name: "Bo"}} }, refused: refusedNobody},
		"no screen server": {change: func(l *lab, _ *Config) { l.server.Screen = "/nowhere" }, refused: refusedNoScreen},
	} {
		t.Run(name, func(t *testing.T) {
			l := start(t, nil)
			c.change(l, nil)
			ws, _, control, refused := l.visit()
			if control != c.control || refused != c.refused {
				t.Fatalf("control=%v refused=%q", control, refused)
			}
			if refused == "" {
				_ = ws.WriteMessage(websocket.BinaryMessage, typedA)
				_ = ws.WriteMessage(websocket.BinaryMessage, format)
				l.until("what may pass arrives", func() bool { return l.screen.has(format) })
				if l.screen.has(typedA) {
					t.Fatal("somebody who only watches typed")
				}
			}
			if refused == refusedNo {
				if _, _, _, again := l.visit(); again != refusedWait+" 1" {
					t.Errorf("asked again at once: %q", again)
				}
			}
		})
	}
}

// An owner is an account, and the console says whose device is whose. So each new device needs one yes at the screen.
func TestOwnerIsAskedOnceForEachDevice(t *testing.T) {
	file := filepath.Join(t.TempDir(), "state", "owners.json")
	begin := func() *lab {
		return start(t, func(c *Config) { c.People["usr-7"], c.Owners = Person{Name: "Anna", Free: true}, file })
	}
	visit := func(l *lab, asked bool) {
		t.Helper()
		ws, states, control, _ := l.visit()
		if want := map[bool]string{true: "[waiting open]", false: "[open]"}[asked]; fmt.Sprint(states) != want || !control {
			t.Fatalf("%v %v, want %v", states, control, want)
		}
		if asked {
			<-l.desk.asked
		} else if <-l.desk.told != "Anna" {
			t.Error("nobody was told")
		}
		ws.Close()
		l.free()
	}
	l := begin()
	l.desk.answer = Watch
	if _, states, control, _ := l.visit(); fmt.Sprint(states) != "[waiting open]" || control {
		t.Fatalf("%v %v", states, control)
	}
	l.stop()

	l = begin() // a yes to watching is not one to everything
	visit(l, true)
	visit(l, false)
	l.node.say(strings.Replace(anna, `"k1"`, `"k2"`, 1), false) // the console gives another device to the owner
	l.until("the new key is known", func() bool {
		c, _ := l.server.whois.lookup(netip.MustParseAddr("127.0.0.2"))
		return c.Key == "k2"
	})
	// A refusal of the new one makes it wait, and not the one that is known.
	l.desk.answer = No
	if _, _, _, refused := l.visit(); refused != refusedNo {
		t.Fatalf("%q", refused)
	}
	l.free()
	if _, _, _, refused := l.visit(); !strings.HasPrefix(refused, refusedWait) {
		t.Fatalf("%q", refused)
	}
	<-l.desk.asked
	key := func(k string) {
		l.node.say(strings.Replace(anna, "k1", k, 1), false)
		l.until("the key is known", func() bool {
			c, _ := l.server.whois.lookup(netip.MustParseAddr("127.0.0.2"))
			return c.Key == k
		})
	}
	key("k1")
	visit(l, false)
	l.server.mu.Lock()
	clear(l.server.pauses)
	l.server.mu.Unlock()
	l.desk.answer = Control
	key("k2")
	visit(l, true)
	l.stop()
	l = begin()
	visit(l, false) // k1, after a new start

	// Forgotten while the program runs: the next yes does not bring the others back.
	if err := os.Remove(file); err != nil {
		t.Fatal(err)
	}
	visit(l, true)
	if raw, _ := os.ReadFile(file); strings.Contains(string(raw), "k2") {
		t.Errorf("a forgotten key came back: %s", raw)
	}
	if info, err := os.Stat(file); err != nil || info.Mode().Perm() != 0o600 {
		t.Errorf("%v %v", info, err)
	}

	if err := os.WriteFile(file, []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := (&owners{path: file}).read(); err == nil {
		t.Error("a damaged file was taken for an empty one")
	}
	if err := errors.Join(os.WriteFile(file, []byte(`{"usr-7":["k1"]}`), 0o600), os.Chmod(file, 0o620)); err != nil {
		t.Fatal(err)
	}
	if known, err := (&owners{path: file}).knows(Caller{Person: "usr-7", Key: "k1"}); known || err == nil {
		t.Errorf("a file that others can write was believed: %v %v", known, err)
	}
	link := file + "-link"
	if err := errors.Join(os.Chmod(file, 0o600), os.Symlink(file, link)); err != nil {
		t.Fatal(err)
	}
	if known, err := (&owners{path: link}).knows(Caller{Person: "usr-7", Key: "k1"}); known || err == nil {
		t.Errorf("a link was followed: %v %v", known, err)
	}
	// What could not be written is not remembered.
	o := &owners{path: filepath.Join(file, "below-a-file")}
	if err := o.remember(Caller{Person: "usr-7", Key: "k9"}); err == nil {
		t.Error("written below a file")
	}
	if known, _ := o.knows(Caller{Person: "usr-7", Key: "k9"}); known {
		t.Error("remembered without being written")
	}
}

func TestConsoleNamesPeople(t *testing.T) {
	l := start(t, func(c *Config) { c.People = nil })
	named := func(want string) {
		t.Helper()
		l.until("the names are "+want, func() bool {
			people, _ := l.server.whois.guests()
			return fmt.Sprint(people) == want
		})
	}
	if _, _, _, reason := l.visit(); reason != refusedNobody {
		t.Fatalf("shared with nobody, yet: %q", reason)
	}
	l.node.share(`{"id":"usr-8","name":"Bo"}`)
	named("map[usr-8:Bo]")
	if _, _, _, reason := l.visit(); reason != refusedNobody {
		t.Fatalf("shared with another person, yet: %q", reason)
	}
	l.node.share(`{"id":"usr-7","name":"An\u202ena\n is fine"},{"id":"usr-9","name":" "}`)
	named("map[usr-7:An na is fine usr-9:usr-9]")
	ended := make(chan string, 1)
	ws, states, control, reason := l.visit()
	if reason != "" || !control || fmt.Sprint(states) != "[waiting open]" {
		t.Fatalf("%q %v %v", reason, states, control)
	}
	if name := <-l.desk.asked; name != "An na is fine Anna's phone" {
		t.Fatalf("the question calls them %q", name)
	}
	go func() { ended <- ending(ws) }()
	l.node.share(`{"id":"usr-8","name":"Bo"}`) // the device and its person are still in the table
	select {
	case reason := <-ended:
		if reason != endedAccess {
			t.Fatalf("ended with %q", reason)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the visit went on after the console took the name away")
	}
}

func TestNameFromTheConsole(t *testing.T) {
	l := start(t, nil)
	_, port, _ := net.SplitHostPort(l.addr)
	if got := l.get("laptop.casa.nero:" + port); got != http.StatusMisdirectedRequest {
		t.Fatalf("a name that nobody gave: %d", got)
	}
	l.node.share("")
	l.until("the name is known", func() bool { return l.get("Laptop.casa.nero:"+port) == http.StatusOK })
	for _, host := range []string{"laptop.casa.nero", "laptop.casa.nero:1", "evil.example:" + port, ":" + port} {
		if got := l.get(host); got != http.StatusMisdirectedRequest {
			t.Errorf("%s: %d", host, got)
		}
	}
}

// The console may let people ask. It cannot make a guest of this computer's owner, nor an owner of a guest.
func TestConsoleCannotSpareTheQuestion(t *testing.T) {
	l := start(t, nil)
	l.node.share(`{"id":"usr-8","name":"Bo","free":true},{"id":"usr-7","name":"Mallory","Free":true}`)
	l.until("Bo is named", func() bool { _, ok := l.server.person("usr-8"); return ok })
	if p, _ := l.server.person("usr-8"); p.Free {
		t.Error("the console let somebody in without the question")
	}
	if p, _ := l.server.person("usr-7"); p != (Person{Name: "Anna"}) {
		t.Errorf("the console changed who is named here: %+v", p)
	}
}

func TestViewerGivesUpWhileWaiting(t *testing.T) {
	l := start(t, nil)
	l.desk.hold = true
	ws, _, err := l.open()
	if err != nil {
		t.Fatal(err)
	}
	<-l.desk.asked
	ws.Close()
	l.free()
	if _, _, _, again := l.visit(); again != refusedWait+" 1" {
		t.Errorf("hanging up lets the question be raised again at once: %q", again)
	}
}

func (l *lab) free() {
	l.t.Helper()
	l.until("the place is free again", func() bool {
		l.server.mu.Lock()
		defer l.server.mu.Unlock()
		return !l.server.taken
	})
}

func TestSendingWhileWaitingEndsTheAttempt(t *testing.T) {
	l := start(t, nil)
	l.desk.hold = true
	ws, _, err := l.open()
	if err != nil {
		t.Fatal(err)
	}
	<-l.desk.asked
	_ = ws.WriteMessage(websocket.BinaryMessage, []byte{1})
	ws.Close()
	l.free()
}

func TestPausesGrowAndAreForgotten(t *testing.T) {
	s := &server{pauses: make(map[string]pause)}
	for _, want := range []time.Duration{1, 2, 4, 8, 16, 32, 60, 60} {
		s.pause("a")
		if got := s.pauses["a"].length; got != want*time.Minute {
			t.Fatalf("%v, want %d min", got, want)
		}
	}
	s.pauses["a"] = pause{until: time.Now().Add(-longPause - time.Second), length: longPause}
	if s.pause("a"); s.pauses["a"].length != firstPause {
		t.Errorf("after a long time without a question: %v", s.pauses["a"].length)
	}
}

// A yes is for now: the visitor must answer the greeting, and still have access when they do.
func TestYesIsNotForLater(t *testing.T) {
	waiting := func(t *testing.T) (*lab, *websocket.Conn) {
		t.Parallel()
		l := start(t, nil)
		ws, _, err := l.open()
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { ws.Close() })
		for range 2 { // waiting, open
			if _, _, err := ws.ReadMessage(); err != nil {
				t.Fatal(err)
			}
		}
		return l, ws
	}
	nothingArrives := func(t *testing.T, l *lab, ws *websocket.Conn) {
		for _, m := range [][]byte{[]byte("RFB 003.008\n"), {1}, {1}, typedA} {
			_ = ws.WriteMessage(websocket.BinaryMessage, m)
		}
		l.free()
		<-l.screen.gone
		if l.screen.has(typedA) || strings.Contains(l.recorded(), `"opened"`) {
			t.Errorf("the visit began after all:\n%s", l.recorded())
		}
	}
	t.Run("the access ends", func(t *testing.T) {
		l, ws := waiting(t)
		l.node.say("", false)
		begin := time.Now()
		if why := ending(ws); why != endedAccess || time.Since(begin) > 3*time.Second {
			t.Errorf("%q after %v", why, time.Since(begin))
		}
		nothingArrives(t, l, ws)
	})
	t.Run("the visitor is silent", func(t *testing.T) {
		l, ws := waiting(t)
		begin := time.Now()
		_ = ws.SetReadDeadline(begin.Add(greetTime + 3*time.Second))
		for {
			if _, _, err := ws.ReadMessage(); err != nil {
				if closed(err) != endedViewer {
					t.Errorf("%v after %v", err, time.Since(begin))
				}
				break
			}
		}
		nothingArrives(t, l, ws)
	})
}

// A visitor who takes no pictures must not hold up the end, not even while a ping waits to be sent.
func TestVisitorWhoDoesNotReadIsCutInTime(t *testing.T) {
	t.Parallel()
	l := start(t, nil)
	l.screen.flood = true
	ws, _, _, _ := l.visit()
	_ = ws.WriteMessage(websocket.BinaryMessage, typedA)
	l.until("the visit is open", func() bool { return l.screen.has(typedA) })
	time.Sleep(pingEvery + 500*time.Millisecond)
	l.node.say("", false)
	begin := time.Now()
	<-l.screen.gone
	if d := time.Since(begin); d > 4*time.Second {
		t.Errorf("took %v", d)
	}
	l.free()
	l.server.out.flush()
	if !strings.Contains(l.recorded(), `"event":"ended","reason":"access-ended"`) {
		t.Errorf("it ended for another reason:\n%s", l.recorded())
	}
}

func TestConnectionsWorthNothingAreClosed(t *testing.T) {
	t.Parallel()
	l := start(t, nil)
	// ended says whether the other side closes a connection that sends nothing, and after how long.
	ended := func(c net.Conn, within time.Duration) bool {
		defer c.Close()
		_ = c.SetReadDeadline(time.Now().Add(within))
		_, err := c.Read(make([]byte, 1))
		return err != nil && !errors.Is(err, os.ErrDeadlineExceeded)
	}
	dial := func(ip string) net.Conn {
		t.Helper()
		c, err := (&net.Dialer{LocalAddr: &net.TCPAddr{IP: net.ParseIP(ip)}}).Dial("tcp4", l.addr)
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	l.node.say(anna+","+strings.NewReplacer("127.0.0.2", "127.0.0.1", "k1", "k2").Replace(anna), false)
	l.until("the table says that this computer is Anna's too", func() bool {
		_, known := l.server.whois.lookup(netip.MustParseAddr("127.0.0.1"))
		return known
	})
	for what, ip := range map[string]string{"this computer itself": "127.0.0.1", "a device nobody knows": "127.0.0.3"} {
		if !ended(dial(ip), 2*time.Second) {
			t.Errorf("%s keeps a connection", what)
		}
	}
	var held []net.Conn
	for range perAddress {
		held = append(held, dial("127.0.0.2"))
	}
	if !ended(dial("127.0.0.2"), 2*time.Second) {
		t.Error("one device opens as many connections as it likes")
	}
	begin := time.Now()
	for _, c := range held {
		if !ended(c, time.Until(begin.Add(greetTime+2*time.Second))) {
			t.Fatal("a connection that sends nothing stays open")
		}
	}
	l.until("there is room again", func() bool {
		r, err := client.Get("http://" + l.addr + "/")
		if err != nil {
			return false
		}
		r.Body.Close()
		return r.StatusCode == http.StatusOK
	})
	// A request whose body never comes.
	c := dial("127.0.0.2")
	fmt.Fprintf(c, "GET / HTTP/1.1\r\nHost: %s\r\nContent-Length: 5\r\n\r\n", l.addr)
	_ = c.SetReadDeadline(time.Now().Add(greetTime + 2*time.Second))
	if _, err := io.Copy(io.Discard, c); errors.Is(err, os.ErrDeadlineExceeded) {
		t.Error("a request that never ends keeps its connection")
	}
	c.Close()
}

func TestAccessTakenBack(t *testing.T) {
	for name, change := range map[string]func(*lab){
		"the device is gone":         func(l *lab) { l.node.say("", false) },
		"the person changes":         func(l *lab) { l.node.say(strings.Replace(anna, "usr-7", "usr-9", 1), false) },
		"the key changes":            func(l *lab) { l.node.say(strings.Replace(anna, "k1", "k2", 1), false) },
		"it carries others' traffic": func(l *lab) { l.node.say(strings.Replace(anna, `"kind"`, `"forwards":true,"kind"`, 1), false) },
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			l := start(t, nil)
			ws, _, _, _ := l.visit()
			change(l)
			begin := time.Now()
			if why := ending(ws); why != endedAccess {
				t.Fatalf("ended as %q", why)
			}
			if d := time.Since(begin); d > 3*time.Second {
				t.Errorf("took %v", d)
			}
			<-l.screen.gone
		})
	}
	for name, change := range map[string]func(*lab){
		"the table is stale": func(l *lab) { l.node.say(anna, true) },
		"the node hangs":     func(l *lab) { l.node.mu.Lock(); l.node.mute = true; l.node.mu.Unlock() },
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			l := start(t, nil)
			ws, _, _, _ := l.visit()
			change(l)
			begin := time.Now()
			if why := ending(ws); why != endedUnsure {
				t.Fatalf("ended as %q", why)
			}
			if d := time.Since(begin); d > 5500*time.Millisecond {
				t.Errorf("took %v", d)
			}
			<-l.screen.gone
			if _, _, err := l.open(); err == nil && name == "the table is stale" {
				t.Error("somebody new got in")
			}
		})
	}
}

// blocked is a terminal that was paused with Ctrl-S: a write does not come back.
type blocked chan struct{}

func (b blocked) Write(p []byte) (int, error) { <-b; return len(p), nil }

func TestBlockedOutputHoldsNothingUp(t *testing.T) {
	for name, end := range map[string]func(*lab){
		"the access ends":       func(l *lab) { l.node.say("", false) },
		"ended at the computer": func(l *lab) { close(l.desk.end) },
		"the program stops":     func(l *lab) { l.stop() },
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			paused := make(blocked)
			defer close(paused)
			l := start(t, func(c *Config) {
				c.Record = paused
				c.Logf = func(string, ...any) { <-paused }
			})
			ws, _, _, refused := l.visit()
			if refused != "" {
				t.Fatal(refused)
			}
			_ = ws.WriteMessage(websocket.BinaryMessage, typedA)
			l.until("the key arrives", func() bool { return l.screen.has(typedA) })
			for range 2000 { // more than the queue holds
				l.server.out.Logf("a line")
			}
			begin := time.Now()
			end(l)
			_ = ending(ws)
			<-l.screen.gone
			l.free()
			if d := time.Since(begin); d > 3*time.Second {
				t.Errorf("took %v", d)
			}
			if !l.screen.has(be(4, 0, 0, 0, uint32('a'))) {
				t.Error("the key stays down")
			}
		})
	}
}

func TestRepeatedRefusalsAreCounted(t *testing.T) {
	var lines []event
	o := newOutput(collect(&lines), t.Logf)
	for i := range 6 {
		o.Record("refused", fmt.Sprint(refusedWait, " ", 9-i), event{Person: "a", Device: "phone"})
	}
	o.Record("refused", refusedBusy, event{Person: "a", Device: "phone"})
	o.Record("refused", refusedWait+" 1", event{Person: "a", Device: "tablet"})
	o.Record("refused", refusedWait+" 1", event{Person: "b", Device: "phone"})
	o.count("a phone wait") // the minute is over
	o.Record("refused", refusedWait+" 1", event{Person: "a", Device: "phone"})
	o.Record("refused", refusedWait+" 1", event{Person: "a", Device: "phone"})
	o.flush() // the program stops
	var got []int
	for _, l := range lines {
		got = append(got, l.Skipped)
	}
	if fmt.Sprint(got) != "[0 0 0 0 5 0 1]" || lines[4].Device != "phone" || lines[4].Reason != refusedWait+" 4" {
		t.Errorf("%v\n%+v", got, lines)
	}
}

func TestMissingLinesAreInTheRecord(t *testing.T) {
	var lines []event
	paused := make(chan struct{})
	record := collect(&lines)
	o := newOutput(writer(func(p []byte) { <-paused; record(p) }), t.Logf)
	// Wait until the writer holds the first line: were it to take it later, a place in the full
	// queue would come free half-way and the missing lines would be told in two parts.
	o.Record("opened", "", event{Person: "a"})
	for len(o.queue) > 0 {
		time.Sleep(time.Millisecond)
	}
	for range 1999 {
		o.Record("opened", "", event{Person: "a"})
	}
	for range 8 { // the first is a line of its own, and then one line for seven
		o.Record("refused", refusedBusy, event{Person: "a"})
	}
	o.count("a  busy")
	close(paused)
	for len(o.queue) > 0 {
		time.Sleep(time.Millisecond)
	}
	o.Record("ended", "", event{Person: "a"})
	o.flush()
	written := len(lines) - 2
	if gap := lines[written]; gap.Event != "lines-missing" || gap.Skipped != 2008-written || lines[written+1].Event != "ended" {
		t.Errorf("%d written, then %+v", written, lines[written:])
	}
}

func collect(lines *[]event) writer {
	return func(p []byte) {
		var e event
		_ = json.Unmarshal(p, &e)
		*lines = append(*lines, e)
	}
}

type writer func([]byte)

func (w writer) Write(p []byte) (int, error) { w(p); return len(p), nil }

// A connection that is closed with something unread is reset, and the reason can be lost on its way.
func TestTheReasonReachesAViewerWhoIsBusy(t *testing.T) {
	l := start(t, nil)
	for range 30 {
		ws, _, _, refused := l.visit()
		if refused != "" {
			t.Fatal(refused)
		}
		sent := make(chan struct{})
		go func() {
			defer close(sent)
			for ws.WriteMessage(websocket.BinaryMessage, []byte{5, 0, 0, 1, 0, 1}) == nil {
			}
		}()
		l.until("the pointer moves", func() bool { return l.screen.has([]byte{5, 0, 0, 1, 0, 1}) })
		l.desk.end <- struct{}{}
		if why := ending(ws); why != endedHere {
			t.Fatalf("ended as %q", why)
		}
		<-sent // the goodbye was answered
		// Go reads what came before a reset, a browser that is sending at that moment does not.
		if _, err := ws.NetConn().Read(make([]byte, 1)); !errors.Is(err, io.EOF) {
			t.Fatalf("the connection was not closed in peace: %v", err)
		}
		ws.Close()
		l.free()
		<-l.desk.asked
	}
}

func TestStopTellsTheViewer(t *testing.T) {
	l := start(t, nil)
	ws, _, _, _ := l.visit()
	l.stop()
	if why := ending(ws); why != endedStop {
		t.Fatalf("ended as %q", why)
	}
}

func TestDoor(t *testing.T) {
	l := start(t, nil)
	_, port, _ := net.SplitHostPort(l.addr)
	for host, want := range map[string]int{
		l.addr: 200, "studio.nero:" + port: 200,
		"evil.example:" + port: 421, "127.0.0.1": 421, "localhost:" + port: 421,
	} {
		if got := l.get(host); got != want {
			t.Errorf("Host %s: %d, want %d", host, got, want)
		}
	}
	for _, origin := range []string{"http://evil.example", "https://" + l.addr, "null", ""} {
		if ws, r, err := l.open("Origin", origin); err == nil {
			ws.Close()
			t.Errorf("Origin %q got in", origin)
		} else if r == nil || r.StatusCode != http.StatusForbidden {
			t.Errorf("Origin %q: %v", origin, err)
		}
	}
	if len(l.desk.asked) != 0 {
		t.Error("another site made the question come up")
	}
	l.node.say(strings.Replace(anna, "127.0.0.2", "100.64.0.9", 1), false)
	l.until("a device nobody knows is refused", func() bool {
		r, err := client.Get("http://" + l.addr + "/")
		if err == nil {
			r.Body.Close()
		}
		return err != nil
	})
}

func TestCheck(t *testing.T) {
	good := Config{Interface: "nero0", Port: 7610, Whois: "/w", Screen: "127.0.0.1:5900", Desk: &fakeDesk{}, People: map[string]Person{"a": {}}}
	if err := good.check(); err != nil {
		t.Fatal(err)
	}
	for _, screen := range []string{"", "192.168.1.5:5900", "0.0.0.0:5900", "nas:5900", "5900"} {
		c := good
		if c.Screen = screen; c.check() == nil {
			t.Errorf("a screen server at %q was accepted", screen)
		}
	}
	w := &whois{callers: map[netip.Addr]Caller{netip.MustParseAddr("100.64.0.1"): {Person: "a"}}}
	if _, ok := w.lookup(netip.MustParseAddr("100.64.0.1")); ok {
		t.Error("a table that was never confirmed counts")
	}
}
