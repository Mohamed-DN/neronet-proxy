// Package desk shares the screen of this computer with chosen people of the mesh, in their browser (ADR 0057).
//
// It stands between the overlay and a screen server that listens on this computer only. The node beside it says who is
// calling, the person at the screen says yes or no, and every message is checked on its way (rfb.go). No third
// computer takes part.
package desk

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

//go:embed web
var web embed.FS

// Person is somebody who may come to this screen.
type Person struct {
	Name string // as the question on the screen calls them
	Free bool   // comes in without the question: the computer is theirs
}

type Config struct {
	Interface string            // the overlay interface
	Port      uint16            // the one port that is opened
	Names     []string          // names of this computer that may stand in the browser's address bar, besides the address
	Whois     string            // the node's whois socket
	Screen    string            // the screen server: 127.0.0.1:5900, or the path of a unix socket
	Password  string            // the screen server's password, if it has one
	People    map[string]Person // by account id; nobody else gets as far as the question
	WatchOnly bool              // nobody uses the keyboard and the mouse, whatever is answered
	Desk      Desk
	Record    io.Writer // one line of JSON for each thing that happened
	Logf      func(string, ...any)
}

const (
	answerTime   = time.Minute
	pauseAfterNo = time.Minute
	greetTime    = 10 * time.Second
	pingEvery    = 15 * time.Second
	silence      = 45 * time.Second
)

// What the page is told, as the reason of the closing frame. The page has the words for each.
const (
	refusedBusy     = "busy"
	refusedWait     = "wait"
	refusedNo       = "no"
	refusedNobody   = "not-allowed"
	refusedNoScreen = "no-screen"
	endedHere       = "ended-here"
	endedAccess     = "access-ended"
	endedScreen     = "screen-ended"
	endedViewer     = "left"
	endedStop       = "stopped"
)

type server struct {
	Config
	whois whois

	mu     sync.Mutex
	taken  bool                 // one person at a time, the question included
	denied map[string]time.Time // when a person was last told no

	visits sync.WaitGroup
}

func (c *Config) check() error {
	if c.Interface == "" || c.Port == 0 || c.Whois == "" || c.Desk == nil {
		return errors.New("an interface, a port, the node's whois socket and somebody to ask are needed")
	}
	if len(c.People) == 0 {
		return errors.New("nobody may come in: name at least one person")
	}
	if !strings.HasPrefix(c.Screen, "/") {
		at, err := netip.ParseAddrPort(c.Screen)
		if err != nil || !at.Addr().IsLoopback() {
			return fmt.Errorf("the screen server must be on this computer (127.0.0.1:5900 or the path of a socket), not %q", c.Screen)
		}
	}
	return nil
}

// Run shares the screen until ctx ends. It waits for the overlay interface, and follows it when the node restarts.
func Run(ctx context.Context, c Config) error {
	if err := c.check(); err != nil {
		return err
	}
	s := &server{Config: c, denied: make(map[string]time.Time)}
	go s.whois.watch(ctx, c.Whois, c.Logf)
	said := ""
	for ctx.Err() == nil {
		ln, index, err := listen(ctx, c.Interface, c.Port)
		if err != nil {
			if err.Error() != said {
				said = err.Error()
				c.Logf("waiting for the overlay: %v", err)
			}
			select {
			case <-ctx.Done():
			case <-time.After(2 * time.Second):
			}
			continue
		}
		said = ""
		c.Logf("the screen is at http://%s", ln.Addr())
		err = s.serve(ctx, ln, func() bool {
			i, addr, err := overlay(c.Interface)
			return err == nil && i == index && addr.String() == ln.Addr().(*net.TCPAddr).IP.String()
		})
		if ctx.Err() == nil {
			c.Logf("listening again: %v", err)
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
	err := srv.Serve(ln)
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
		if !hosts[strings.ToLower(r.Host)] {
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

// enter takes the one place there is, or says why not.
func (s *server) enter(person string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.People[person]; !ok {
		return refusedNobody
	}
	if time.Since(s.denied[person]) < pauseAfterNo {
		return refusedWait // a window that comes back at once wears people down until they say yes
	}
	if s.taken {
		return refusedBusy
	}
	s.taken = true
	return ""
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

	if why := s.enter(caller.Person); why != "" {
		s.end(ws, "refused", why, event)
		return
	}
	defer s.leave()
	person := s.People[caller.Person]

	ctx, cancel := context.WithCancelCause(r.Context())
	defer cancel(nil)
	viewer := newViewer(ws, cancel)
	go s.guard(ctx, cancel, ws, from, caller)

	control := true
	if !person.Free {
		if viewer.tell("waiting", false) != nil {
			return
		}
		s.record("asked", "", event)
		asking, stop := context.WithTimeout(ctx, answerTime)
		answer, err := s.Desk.Ask(asking, person.Name, caller.Device)
		stop()
		if err != nil && ctx.Err() == nil && !errors.Is(err, context.DeadlineExceeded) {
			s.Logf("%v", err)
		}
		if ctx.Err() != nil {
			s.end(ws, "refused", why(ctx), event)
			return
		}
		if err != nil || answer == No {
			s.mu.Lock()
			s.denied[caller.Person] = time.Now()
			s.mu.Unlock()
			s.end(ws, "refused", refusedNo, event)
			return
		}
		control = answer == Control
	}
	control = control && !s.WatchOnly

	screen, err := s.dial(ctx)
	if err != nil {
		s.Logf("%v", err)
		s.end(ws, "refused", refusedNoScreen, event)
		return
	}
	defer screen.Close()
	event.Control, event.Free = control, person.Free
	if viewer.tell("open", control) != nil || openViewer(viewer) != nil {
		s.end(ws, "refused", endedViewer, event)
		return
	}
	s.record("opened", "", event)
	if person.Free {
		s.Desk.Tell(person.Name)
	} else {
		go func() {
			if err := s.Desk.Show(ctx, person.Name, control); err != nil && ctx.Err() == nil {
				s.Logf("the window that shows the visit closed: %v", err)
			}
			cancel(errors.New(endedHere))
		}()
	}

	in := &input{control: control}
	typed := make(chan struct{})
	go func() {
		defer close(typed)
		err := in.toScreen(screen, viewer)
		if ctx.Err() == nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrClosedPipe) {
			s.Logf("%v", err)
		}
		cancel(errors.New(endedViewer))
	}()
	go func() {
		err := toViewer(viewer, screen)
		if ctx.Err() == nil {
			s.Logf("%v", err)
		}
		cancel(errors.New(endedScreen))
	}()
	<-ctx.Done()
	s.end(ws, "ended", why(ctx), event)
	_ = ws.Close()
	viewer.close()
	_ = screen.SetDeadline(time.Now().Add(2 * time.Second))
	<-typed
	in.release(screen)
}

// guard ends the session when the viewer is silent for too long and when the node takes the caller back.
func (s *server) guard(ctx context.Context, cancel context.CancelCauseFunc, ws *websocket.Conn, from netip.Addr, c Caller) {
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	pinged := time.Now()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		if !s.whois.still(from, c) {
			cancel(errors.New(endedAccess))
			return
		}
		if time.Since(pinged) >= pingEvery {
			pinged = time.Now()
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
	case endedHere, endedAccess, endedScreen, endedViewer:
		return cause
	}
	return endedStop
}

type event struct {
	At      time.Time `json:"at"`
	Event   string    `json:"event"`
	Reason  string    `json:"reason,omitempty"`
	Person  string    `json:"person"`
	Device  string    `json:"device"`
	Address string    `json:"address"`
	Control bool      `json:"control"`
	Free    bool      `json:"without_asking"`
}

func (s *server) record(what, why string, e event) {
	e.At, e.Event, e.Reason = time.Now().UTC(), what, why
	line, _ := json.Marshal(e)
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, err := s.Record.Write(append(line, '\n')); err != nil {
		s.Logf("the record of visits cannot be written: %v", err)
	}
}

func (s *server) end(ws *websocket.Conn, what, why string, e event) {
	s.record(what, why, e)
	_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(4000, why), time.Now().Add(time.Second))
}

// viewer is the browser's end as a stream of bytes. One goroutine reads from the start, so that a viewer who gives up
// is noticed while the question is still on the screen.
type viewer struct {
	ws *websocket.Conn
	in *io.PipeReader
}

func newViewer(ws *websocket.Conn, cancel context.CancelCauseFunc) *viewer {
	out, in := io.Pipe()
	ws.SetReadLimit(maxText + 1<<10)
	alive := func(string) error { return ws.SetReadDeadline(time.Now().Add(silence)) }
	_ = alive("")
	ws.SetPongHandler(alive)
	go func() {
		for {
			kind, r, err := ws.NextReader()
			if err == nil && kind == websocket.BinaryMessage {
				_, err = io.Copy(in, r)
			}
			if err != nil {
				cancel(errors.New(endedViewer))
				_ = in.CloseWithError(io.EOF)
				return
			}
		}
	}()
	return &viewer{ws: ws, in: out}
}

func (v *viewer) close() { _ = v.in.Close() }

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
