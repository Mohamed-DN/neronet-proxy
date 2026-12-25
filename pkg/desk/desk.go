// Package desk shares the screen of this computer with chosen people of the mesh, in their browser (ADR 0057).
//
// It stands between the overlay and a screen server that listens on this computer only. The node beside it says who is
// calling, the person at the screen says yes or no, and every message is checked on its way (rfb.go). No third
// computer takes part.
package desk

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

//go:embed web
var web embed.FS

// Person is somebody who may come to this screen.
type Person struct {
	Name string // as the question on the screen calls them
	Free bool   // the computer is theirs: comes in without the question from a device that had a yes before
}

type Config struct {
	Interface string            // the overlay interface
	Port      uint16            // the one port that is opened
	Names     []string          // names of this computer that may stand in the browser's address bar, besides the address
	Whois     string            // the node's whois socket
	Screen    string            // the screen server: 127.0.0.1:5900, or the path of a unix socket
	Password  string            // the screen server's password, if it has one
	People    map[string]Person // by account id: named here, besides those the console names; nobody else gets as far as the question
	Owners    string            // the file with the devices from which owners came in; needed when there is an owner
	WatchOnly bool              // nobody uses the keyboard and the mouse, whatever is answered
	Desk      Desk
	Watch     func(State) // told how things stand, once a second; may be nil
	Record    io.Writer   // one line of JSON for each thing that happened
	Logf      func(string, ...any)
}

const (
	answerTime = time.Minute
	firstPause = time.Minute // after a question that did not end in a yes; it doubles each time
	longPause  = time.Hour   // up to this, and after as long without a question it starts from the first again
	greetTime  = 10 * time.Second
	sendTime   = time.Minute
	pingEvery  = 15 * time.Second
	silence    = 45 * time.Second
)

// What the page is told, as the reason of the closing frame. The page has the words for each.
const (
	refusedBusy     = "busy"
	refusedWait     = "wait" // followed by the minutes
	refusedNo       = "no"
	refusedNobody   = "not-allowed"
	refusedNoScreen = "no-screen"
	endedHere       = "ended-here"
	endedNoWindow   = "no-window" // nobody could be told that somebody is connected
	endedAccess     = "access-ended"
	endedUnsure     = "unconfirmed"
	endedScreen     = "screen-ended"
	endedViewer     = "left"
	endedStop       = "stopped"
)

type server struct {
	Config
	out   *output
	whois whois
	known owners
	open  atomic.Bool // the port is open

	mu     sync.Mutex
	taken  bool             // one person at a time, the question included
	pauses map[string]pause // by person: when they may raise the question again

	visits sync.WaitGroup
}

type pause struct {
	until  time.Time
	length time.Duration
}

func (c *Config) hasOwner() bool {
	for _, p := range c.People {
		if p.Free {
			return true
		}
	}
	return false
}

func (c *Config) check() error {
	if c.Interface == "" || c.Port == 0 || c.Whois == "" || c.Desk == nil {
		return errors.New("an interface, a port, the node's whois socket and somebody to ask are needed")
	}
	if c.hasOwner() && c.Owners == "" {
		return errors.New("an owner needs a file in which their devices are remembered")
	}
	if !strings.HasPrefix(c.Screen, "/") {
		at, err := netip.ParseAddrPort(c.Screen)
		if err != nil || !at.Addr().IsLoopback() {
			return fmt.Errorf("the screen server must be on this computer (127.0.0.1:5900 or the path of a socket), not %q", c.Screen)
		}
	}
	return nil
}

// State is how things stand, for the window that shows it.
type State struct {
	Connected bool     // the node answers and is connected
	Open      bool     // so is the port
	Visited   bool     // somebody is here or at the question
	Ask, Free []string // the names of those who may ask, and of those who need not, sorted
}

func (s *server) report(ctx context.Context) {
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for ctx.Err() == nil {
		named, connected := s.whois.guests()
		now := State{Connected: connected, Open: s.open.Load()}
		for _, p := range s.People {
			if p.Free {
				now.Free = append(now.Free, p.Name)
			} else {
				now.Ask = append(now.Ask, p.Name)
			}
		}
		for id, name := range named {
			if _, here := s.People[id]; !here {
				now.Ask = append(now.Ask, name)
			}
		}
		slices.Sort(now.Ask)
		slices.Sort(now.Free)
		s.mu.Lock()
		now.Visited = s.taken
		s.mu.Unlock()
		s.Watch(now)
		select {
		case <-ctx.Done():
		case <-tick.C:
		}
	}
}

// Run shares the screen until ctx ends. It waits for the overlay interface, and follows it when the node restarts.
func Run(ctx context.Context, c Config) error {
	if err := c.check(); err != nil {
		return err
	}
	s := &server{Config: c, out: newOutput(c.Record, c.Logf), pauses: make(map[string]pause), known: owners{path: c.Owners}}
	defer s.out.flush()
	if c.hasOwner() {
		if _, err := s.known.read(); err != nil {
			return err
		}
	}
	go s.whois.watch(ctx, c.Whois, s.out.Logf)
	if c.Watch != nil {
		go s.report(ctx)
	}
	said := ""
	for ctx.Err() == nil {
		ln, index, err := listen(ctx, c.Interface, c.Port)
		if err != nil {
			if err.Error() != said {
				said = err.Error()
				s.out.Logf("waiting for the overlay: %v", err)
			}
			select {
			case <-ctx.Done():
			case <-time.After(2 * time.Second):
			}
			continue
		}
		said = ""
		s.out.Logf("the screen is at http://%s", ln.Addr())
		s.open.Store(true)
		err = s.serve(ctx, ln, func() bool {
			i, addr, err := overlay(c.Interface)
			return err == nil && i == index && addr.String() == ln.Addr().(*net.TCPAddr).IP.String()
		})
		s.open.Store(false)
		if ctx.Err() == nil {
			s.out.Logf("listening again: %v", err)
		}
	}
	return nil
}

// serve answers on ln until ctx ends or valid says that the listener's address is no longer this computer's.
func (s *server) serve(ctx context.Context, ln net.Listener, valid func() bool) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	srv := &http.Server{
		Handler:           s.handler(ln.Addr().String()),
		ReadHeaderTimeout: greetTime,
		ReadTimeout:       greetTime, // these two end where a visit begins, which has limits of its own
		WriteTimeout:      sendTime,
		IdleTimeout:       time.Minute,
		MaxHeaderBytes:    16 << 10,
		BaseContext:       func(net.Listener) context.Context { return ctx },
	}
	go func() {
		tick := time.NewTicker(2 * time.Second)
		defer tick.Stop()
		for ctx.Err() == nil && valid() {
			select {
			case <-ctx.Done():
			case <-tick.C:
			}
		}
		cancel()
		_ = srv.Close()
	}()
	err := srv.Serve(&door{Listener: ln, open: make(map[netip.Addr]int), knows: func(from netip.Addr) bool {
		_, known := s.whois.lookup(from)
		return known
	}})
	cancel()
	s.visits.Wait() // so that whoever is connected is told, and lets go of the keys
	return err
}

type callerKey struct{}

func (s *server) handler(at string) http.Handler {
	_, port, _ := net.SplitHostPort(at)
	hosts := map[string]bool{at: true}
	for _, n := range s.Names {
		hosts[strings.ToLower(net.JoinHostPort(n, port))] = true
	}
	files, _ := fs.Sub(web, "web")
	static := http.FileServerFS(files)
	mux := http.NewServeMux()
	mux.HandleFunc("GET /screen", s.screen)
	mux.Handle("GET /", static)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// The caller's address is their pass, so a page of some other site must not borrow it: neither under a name
		// of its own that points here, nor (in screen) from its own origin.
		name, at, _ := net.SplitHostPort(r.Host)
		if !hosts[strings.ToLower(r.Host)] && (at != port || !s.whois.calls(name)) {
			http.Error(w, "This is not an address of this computer.", http.StatusMisdirectedRequest)
			return
		}
		from, err := netip.ParseAddrPort(r.RemoteAddr)
		caller, known := s.whois.lookup(from.Addr())
		if err != nil || !known {
			http.Error(w, "NeroNet does not know whose device this is.", http.StatusForbidden)
			return
		}
		h := w.Header()
		h.Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; "+
			"connect-src 'self' ws://"+r.Host+"; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Cross-Origin-Resource-Policy", "same-origin")
		h.Set("Cache-Control", "no-cache")
		mux.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), callerKey{}, caller)))
	})
}

var upgrader = websocket.Upgrader{
	HandshakeTimeout: greetTime,
	CheckOrigin:      func(r *http.Request) bool { return r.Header.Get("Origin") == "http://"+r.Host },
}

// person is who an account is to this computer. Being named here counts first: only that can spare the question.
func (s *server) person(id string) (Person, bool) {
	if p, ok := s.People[id]; ok {
		return p, true
	}
	named, _ := s.whois.guests()
	name, ok := named[id]
	return Person{Name: name}, ok
}

// enter takes the one place there is, or says why not. free is for an owner on a device that had a yes here: no question,
// and so no pause after one that another device raised.
func (s *server) enter(c Caller) (person Person, free bool, refusal string) {
	person, ok := s.person(c.Person)
	if !ok {
		return person, false, refusedNobody
	}
	if person.Free {
		var err error
		if free, err = s.known.knows(c); err != nil {
			s.out.Logf("the owner is asked about: %v", err)
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if left := time.Until(s.pauses[c.Person].until); left > 0 && !free {
		return person, false, fmt.Sprintf("%s %d", refusedWait, int(math.Ceil(left.Minutes())))
	}
	if s.taken {
		return person, false, refusedBusy
	}
	s.taken = true
	return person, free, ""
}

// pause keeps a person from raising the question again for a while, longer each time. A window that comes back at once
// takes the keyboard away from whoever works there, and wears people down until they say yes.
func (s *server) pause(person string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p := s.pauses[person]
	if time.Since(p.until) > longPause {
		p.length = 0
	}
	p.length = min(max(2*p.length, firstPause), longPause)
	p.until = time.Now().Add(p.length)
	s.pauses[person] = p
}

func (s *server) leave() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.taken = false
}

func (s *server) screen(w http.ResponseWriter, r *http.Request) {
	caller := r.Context().Value(callerKey{}).(Caller)
	from := netip.MustParseAddrPort(r.RemoteAddr).Addr()
	ws, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	s.visits.Add(1)
	defer s.visits.Done()
	defer ws.Close()
	event := event{Person: caller.Person, Device: caller.Device, Address: from.String()}

	ctx, cancel := context.WithCancelCause(r.Context())
	defer cancel(nil)
	viewer := newViewer(ws, cancel)
	// Whatever the visit is waiting for, nothing of the viewer's is read once it is over.
	context.AfterFunc(ctx, viewer.close)

	person, free, refusal := s.enter(caller)
	if refusal != "" {
		s.end(viewer, "refused", refusal, event)
		return
	}
	defer s.leave()
	go s.guard(ctx, cancel, from, caller)
	go ping(ctx, ws)

	control := true
	if !free {
		if viewer.tell("waiting", false) != nil {
			return
		}
		s.out.Record("asked", "", event)
		asking, stop := context.WithTimeout(ctx, answerTime)
		answer, err := s.Desk.Ask(asking, person.Name, s.whois.device(caller.Device), person.Free)
		stop()
		if err != nil && ctx.Err() == nil && !errors.Is(err, context.DeadlineExceeded) {
			s.out.Logf("%v", err)
		}
		// Hanging up counts too: otherwise the question could be raised without end.
		if ctx.Err() != nil {
			s.pause(caller.Person)
			s.end(viewer, "refused", why(ctx), event)
			return
		}
		if err != nil || answer == No {
			s.pause(caller.Person)
			s.end(viewer, "refused", refusedNo, event)
			return
		}
		s.mu.Lock()
		delete(s.pauses, caller.Person)
		s.mu.Unlock()
		control = answer == Control
		if person.Free && control {
			if err := s.known.remember(caller); err != nil {
				s.out.Logf("the device is not remembered, so the question comes again: %v", err)
			}
		}
	}
	control = control && !s.WatchOnly

	screen, err := s.dial(ctx)
	if ctx.Err() == nil && err != nil {
		s.out.Logf("%v", err)
		s.end(viewer, "refused", refusedNoScreen, event)
		return
	}
	if err == nil {
		defer screen.Close()
		event.Control, event.Free = control, free
		err = viewer.greet(control, cancel)
	}
	// The access may have ended, or the viewer may have kept silent, since the yes. A yes is for now, not for later.
	if err != nil || ctx.Err() != nil {
		cancel(errors.New(endedViewer)) // unless there is a reason already
		s.end(viewer, "refused", why(ctx), event)
		return
	}
	s.out.Record("opened", "", event)
	if free {
		s.Desk.Tell(person.Name)
	} else {
		go func() {
			over := endedHere
			if err := s.Desk.Show(ctx, person.Name, control); err != nil && ctx.Err() == nil {
				s.out.Logf("the window that shows the visit closed: %v", err)
				over = endedNoWindow
			}
			cancel(errors.New(over))
		}()
	}

	in := &input{control: control}
	typed := make(chan struct{})
	go func() {
		defer close(typed)
		err := in.toScreen(screen, viewer)
		if ctx.Err() == nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrClosedPipe) {
			s.out.Logf("%v", err)
		}
		cancel(errors.New(endedViewer))
	}()
	go func() {
		err := toViewer(viewer, screen)
		if ctx.Err() == nil {
			s.out.Logf("%v", err)
		}
		cancel(errors.New(endedScreen))
	}()
	<-ctx.Done()
	told := viewer.bye(why(ctx))
	viewer.close()
	_ = screen.SetDeadline(time.Now().Add(2 * time.Second))
	<-typed
	in.release(screen)
	_ = screen.Close()
	s.out.Record("ended", why(ctx), event)
	viewer.leave(told)
}

// guard ends the session when the node takes the caller back, or no longer vouches for anybody.
func (s *server) guard(ctx context.Context, cancel context.CancelCauseFunc, from netip.Addr, c Caller) {
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		over := s.whois.still(from, c)
		if _, named := s.person(c.Person); over == "" && !named {
			over = endedAccess
		}
		if over != "" {
			cancel(errors.New(over))
			return
		}
	}
}

// ping makes a viewer who is there answer, so that silence means that they are gone. It is apart from guard because it
// waits for a viewer who does not read.
func ping(ctx context.Context, ws *websocket.Conn) {
	tick := time.NewTicker(pingEvery)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			_ = ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(greetTime))
		}
	}
}

func (s *server) dial(ctx context.Context) (net.Conn, error) {
	network := "tcp"
	if strings.HasPrefix(s.Screen, "/") {
		network = "unix"
	}
	conn, err := (&net.Dialer{Timeout: greetTime}).DialContext(ctx, network, s.Screen)
	if err != nil {
		return nil, fmt.Errorf("the screen server does not answer: %w", err)
	}
	defer context.AfterFunc(ctx, func() { conn.Close() })()
	_ = conn.SetDeadline(time.Now().Add(greetTime))
	if err := openScreen(conn, s.Password); err != nil {
		conn.Close()
		return nil, err
	}
	_ = conn.SetDeadline(time.Time{})
	return conn, nil
}

func why(ctx context.Context) string {
	switch cause := context.Cause(ctx).Error(); cause {
	case endedHere, endedNoWindow, endedAccess, endedUnsure, endedScreen, endedViewer:
		return cause
	}
	return endedStop
}

// end closes the connection first and records it then.
func (s *server) end(v *viewer, what, why string, e event) {
	told := v.bye(why)
	s.out.Record(what, why, e)
	v.leave(told)
}

// viewer is the browser's end as a stream of bytes. One goroutine reads from the start, so that a viewer who gives up
// is noticed while the question is still on the screen.
type viewer struct {
	ws     *websocket.Conn
	in     *io.PipeReader
	opened atomic.Bool   // from here on binary messages are expected
	gone   chan struct{} // closed when nothing more comes from the browser
}

func newViewer(ws *websocket.Conn, cancel context.CancelCauseFunc) *viewer {
	out, in := io.Pipe()
	v := &viewer{ws: ws, in: out, gone: make(chan struct{})}
	ws.SetReadLimit(maxText + 1<<10)
	alive := func(string) error { return ws.SetReadDeadline(time.Now().Add(silence)) }
	_ = alive("")
	ws.SetPongHandler(alive)
	go func() {
		defer close(v.gone)
		for {
			kind, r, err := ws.NextReader()
			if err == nil && kind == websocket.BinaryMessage {
				if !v.opened.Load() {
					// Nobody would read it, and this loop would stand still and not notice that the viewer left.
					err = errors.New("the viewer sent something before the screen was open")
				} else {
					_, err = io.Copy(in, r)
				}
			}
			if err != nil {
				cancel(errors.New(endedViewer))
				_ = in.CloseWithError(io.EOF)
				for err = nil; err == nil; { // see leave
					_, _, err = ws.NextReader()
				}
				return
			}
		}
	}()
	return v
}

// greet opens the screen to the viewer, who has a moment to answer.
func (v *viewer) greet(control bool, cancel context.CancelCauseFunc) error {
	late := time.AfterFunc(greetTime, func() { cancel(errors.New(endedViewer)) })
	defer late.Stop()
	v.opened.Store(true)
	if err := v.tell("open", control); err != nil {
		return err
	}
	return openViewer(v)
}

// close lets nothing more of the viewer's through.
func (v *viewer) close() { _ = v.in.Close() }

// bye tells the browser that it is over and why. It says whether that could be sent.
func (v *viewer) bye(why string) bool {
	return v.ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(4000, why), time.Now().Add(time.Second)) == nil
}

// leave closes the connection once the browser has answered the goodbye, or has had a moment to. Closed with something
// of the browser's still unread, the connection would be reset, and the browser could lose the reason.
func (v *viewer) leave(told bool) {
	if told {
		select {
		case <-v.gone:
		case <-time.After(time.Second):
		}
	}
	_ = v.ws.Close()
}

func (v *viewer) Read(p []byte) (int, error) { return v.in.Read(p) }

func (v *viewer) Write(p []byte) (int, error) {
	_ = v.ws.SetWriteDeadline(time.Now().Add(silence))
	if err := v.ws.WriteMessage(websocket.BinaryMessage, p); err != nil {
		return 0, err
	}
	return len(p), nil
}

// tell says how far things are. These are text messages; the screen itself is binary.
func (v *viewer) tell(state string, control bool) error {
	_ = v.ws.SetWriteDeadline(time.Now().Add(greetTime))
	return v.ws.WriteJSON(map[string]any{"state": state, "control": control})
}
