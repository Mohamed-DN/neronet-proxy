package door

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	headerLimit    = 4096
	headerPatience = 5 * time.Second
	// perDevice is more than a browser opens for a page full of pictures, and too few to use the door up.
	perDevice = 128
	inAll     = 4096
)

// Config is what a door is made with.
type Config struct {
	// Certificate answers with the certificate in use now.
	Certificate func() (*tls.Certificate, error)
	// Request answers with what the door asks its next certificate with, or nil. Nil itself is a door that asks for none.
	Request func() *Request
	// NodeUID is the user the node runs as. Nobody else may bring a connection. Negative turns the check off, for a
	// system whose sockets do not say who is at the other end.
	NodeUID int
	// Closed are programs of NeroNet that no page may lead to (Service.Check).
	Closed []netip.AddrPort
	// KeyChanged is told of a service whose program shows another key.
	KeyChanged func(service string)
	// Sessions is a directory of the door alone, in which it keeps what the browsers of its links are known by. Empty for
	// none: they open their link again when the door was restarted.
	Sessions string
	Logf     func(format string, args ...any)
}

// Door serves the pages.
type Door struct {
	certificate func() (*tls.Certificate, error)
	request     func() *Request
	nodeUID     int
	closed      []netip.AddrPort
	keyChanged  func(string)
	logf        func(string, ...any)
	loopback    net.IP

	pages   atomic.Pointer[map[string]*page] // by id
	refused atomic.Pointer[[]string]         // ids of what may not be served
	states  atomic.Pointer[[]State]
	changed chan struct{} // the pages did

	mu   sync.Mutex
	open map[string]int // connections of each device
	here map[*visitor]struct{}
	// outside is how many of those came through an entrance.
	outside     int
	links       map[string]Link      // by id
	used        map[string]time.Time // by id of the link
	strangers   int
	strangersAt time.Time

	sessions *sessions
}

// New makes a door that has no page yet.
func New(c Config) *Door {
	d := &Door{certificate: c.Certificate, request: c.Request, nodeUID: c.NodeUID, closed: c.Closed, keyChanged: c.KeyChanged, logf: c.Logf,
		loopback: net.IPv4(127, 0, 0, 2), open: make(map[string]int), here: make(map[*visitor]struct{}),
		links: make(map[string]Link), used: make(map[string]time.Time),
		changed: make(chan struct{}, 1)}
	if d.logf == nil {
		d.logf = log.Printf
	}
	d.pages.Store(&map[string]*page{})
	d.refused.Store(&[]string{})
	d.states.Store(&[]State{})
	d.sessions = newSessions(c.Sessions, d.logf)
	return d
}

// SetServices replaces what the door serves. One that may not be served is left out and named in the error; the others
// work. A service that did not change keeps its connections; those to one that changed or went are closed, with whatever
// they were doing.
func (d *Door) SetServices(services []Service) error {
	before, next, names := *d.pages.Load(), make(map[string]*page, len(services)), make(map[string]string)
	var refused []error
	ids := []string{}
	for _, s := range services {
		if err := s.Check(d.closed); err != nil {
			refused, ids = append(refused, err), append(ids, s.ID)
			continue
		}
		if other, taken := names[s.Name]; taken || next[s.ID] != nil {
			refused = append(refused, fmt.Errorf("service %s: %s has that name or id already", s.ID, other))
			ids = append(ids, s.ID)
			continue
		}
		names[s.Name] = s.ID
		if was := before[s.ID]; was != nil && same(was.Service, s) {
			next[s.ID] = was
		} else {
			next[s.ID] = newPage(s, d)
		}
	}
	d.mu.Lock()
	d.pages.Store(&next)
	var out []*visitor
	for v := range d.here {
		if next[v.visit.Service] != v.page {
			out = append(out, v)
		}
	}
	d.mu.Unlock()
	for _, v := range out {
		_ = v.Close()
	}
	d.refused.Store(&ids)
	select {
	case d.changed <- struct{}{}:
	default:
	}
	for id, was := range before {
		if next[id] != was {
			was.proxy.Transport.(*http.Transport).CloseIdleConnections()
		}
	}
	return errors.Join(refused...)
}

func same(a, b Service) bool {
	x, _ := json.Marshal(a)
	y, _ := json.Marshal(b)
	return string(x) == string(y)
}

// visitor is one connection of a device. The node ends it by closing its side.
type visitor struct {
	net.Conn
	read  *bufio.Reader
	visit Visit
	page  *page
	// links are those the requests on it belonged to. Guarded by the lock of the door.
	links map[string]Link
	came  time.Time
	wrong atomic.Int32 // secrets that opened nothing
	// opening is whether a secret is being read. One at a time, or a stranger could make the door wait for thousands.
	opening atomic.Bool
	once    sync.Once
	left    func()
}

func (v *visitor) Read(b []byte) (int, error) { return v.read.Read(b) }
func (v *visitor) Close() error {
	v.once.Do(v.left)
	return v.Conn.Close()
}

type visitorKey struct{}

func visitOf(ctx context.Context) Visit { return ctx.Value(visitorKey{}).(*visitor).visit }

// Serve takes the connections the node brings until ctx ends.
func (d *Door) Serve(ctx context.Context, from net.Listener) error {
	done := make(chan struct{})
	inside := &queue{addr: from.Addr(), ready: make(chan net.Conn), done: done}
	outside := &queue{addr: from.Addr(), ready: make(chan net.Conn), done: done}
	devices, visitors := d.server(), d.server()
	// Who comes from the internet may be anybody, and may ask before showing a link. One request takes little, so what one
	// connection can hold at a time is what counts.
	visitors.MaxHeaderBytes = 16 << 10
	visitors.HTTP2 = &http.HTTP2Config{MaxConcurrentStreams: 32, MaxReceiveBufferPerConnection: 256 << 10, MaxReceiveBufferPerStream: 128 << 10}
	stop := context.AfterFunc(ctx, func() {
		close(done)
		_ = from.Close()
		_ = devices.Close()
		_ = visitors.Close()
	})
	defer stop()
	go d.receive(from, inside, outside)
	ended := make(chan error, 2)
	go func() { ended <- visitors.ServeTLS(outside, "", "") }()
	go func() { ended <- devices.ServeTLS(inside, "", "") }()
	if err := errors.Join(<-ended, <-ended); ctx.Err() == nil {
		return err
	}
	return nil
}

func (d *Door) server() *http.Server {
	return &http.Server{
		Handler:           http.HandlerFunc(d.serve),
		ReadHeaderTimeout: 15 * time.Second,
		IdleTimeout:       2 * time.Minute,
		MaxHeaderBytes:    64 << 10,
		ErrorLog:          log.New(io.Discard, "", 0), // handshakes that fail, with whatever was sent
		TLSConfig:         &tls.Config{MinVersion: tls.VersionTLS12, GetConfigForClient: d.greet},
		ConnContext: func(ctx context.Context, c net.Conn) context.Context {
			if t, ok := c.(*tls.Conn); ok {
				c = t.NetConn()
			}
			return context.WithValue(ctx, visitorKey{}, c)
		},
	}
}

// queue gives a web server the connections whose header has been read.
type queue struct {
	addr  net.Addr
	ready chan net.Conn
	done  chan struct{} // the door ends
	err   error         // why there are no more, once ready is closed
}

func (q *queue) Accept() (net.Conn, error) {
	c, ok := <-q.ready
	if !ok {
		return nil, q.err
	}
	return c, nil
}

func (q *queue) Addr() net.Addr { return q.addr }
func (q *queue) Close() error   { return nil }

func (d *Door) receive(from net.Listener, inside, outside *queue) {
	var waiting sync.WaitGroup
	defer func() {
		waiting.Wait()
		close(inside.ready)
		close(outside.ready)
	}()
	var pause time.Duration
	for {
		c, err := from.Accept()
		if err != nil {
			var passing interface{ Temporary() bool }
			if !errors.As(err, &passing) || !passing.Temporary() {
				inside.err, outside.err = err, err
				return
			}
			// Too many open files, or a visitor that hung up at once: the door stays open, as the web server's own would.
			pause = min(max(2*pause, 5*time.Millisecond), time.Second)
			d.logf("taking a connection failed, trying again in %v: %v", pause, err)
			select {
			case <-time.After(pause):
			case <-inside.done:
			}
			continue
		}
		pause = 0
		waiting.Go(func() {
			v, err := d.admit(c)
			if errors.Is(err, errAsked) {
				d.tell(c, v.visit)
				return
			}
			if errors.Is(err, errOutside) {
				d.stranger()
				_ = c.Close()
				return
			}
			if err != nil {
				d.logf("a connection was not taken: %v", err)
				_ = c.Close()
				return
			}
			if v.visit.Plain {
				go d.sendOn(v) // it ends by itself, and nobody waits for it
				return
			}
			to := inside
			if v.visit.Entrance {
				to = outside
			}
			select {
			case to.ready <- v:
			case <-to.done:
				_ = v.Close()
			}
		})
	}
}

// errAsked is a node that asks the door itself something.
var errAsked = errors.New("the node asks the door")

// errOutside is a visitor from outside for whom there is no link, or no room.
var errOutside = errors.New("nobody from outside is let in here now")

// admit reads who comes for what.
func (d *Door) admit(c net.Conn) (*visitor, error) {
	if d.nodeUID >= 0 {
		uid, err := uidOf(c)
		if err != nil || uid != d.nodeUID {
			return nil, fmt.Errorf("it was brought by user %d and not by the node (%v)", uid, err)
		}
	}
	_ = c.SetReadDeadline(time.Now().Add(headerPatience))
	read := bufio.NewReaderSize(c, headerLimit)
	line, err := read.ReadSlice('\n')
	if err != nil {
		return nil, fmt.Errorf("no header: %w", err)
	}
	v := &visitor{Conn: c, read: read, came: time.Now()}
	if err := json.Unmarshal(line, &v.visit); err != nil {
		return nil, errors.New("the header is none")
	}
	if v.visit.States || v.visit.Request || v.visit.Uses {
		return v, errAsked
	}
	if err := v.visit.check(); err != nil {
		return nil, err
	}
	_ = c.SetReadDeadline(time.Time{})
	device := v.visit.Device
	var gives *visitor // its place
	defer func() {
		if gives != nil {
			_ = gives.Close()
		}
	}()
	d.mu.Lock()
	defer d.mu.Unlock()
	if v.page = (*d.pages.Load())[v.visit.Service]; v.page == nil {
		return nil, fmt.Errorf("there is no service %q here", v.visit.Service)
	}
	if v.visit.Entrance {
		// Counted apart: whatever comes from the internet leaves the places of the devices alone.
		if !d.linkedLocked(v.visit.Service) {
			return nil, errOutside
		}
		if strangers, oldest := d.strangersLocked(); strangers >= maxStrangers || d.outside >= maxOutside {
			if oldest == nil {
				return nil, errOutside
			}
			gives = oldest
			d.leaveLocked(oldest)
		}
		d.outside++
		d.here[v] = struct{}{}
		v.left = func() {
			d.mu.Lock()
			defer d.mu.Unlock()
			d.leaveLocked(v)
		}
		return v, nil
	}
	if inside := len(d.here) - d.outside; d.open[device] >= perDevice || inside >= inAll {
		return nil, fmt.Errorf("device %q has %d connections open, of %d in all", device, d.open[device], inside)
	}
	d.open[device]++
	d.here[v] = struct{}{}
	v.left = func() {
		d.mu.Lock()
		defer d.mu.Unlock()
		delete(d.here, v)
		if d.open[device]--; d.open[device] == 0 {
			delete(d.open, device)
		}
	}
	return v, nil
}

// strangersLocked are the visitors from outside who have shown no link yet: how many, and who came first.
func (d *Door) strangersLocked() (n int, oldest *visitor) {
	if d.outside < maxStrangers {
		return 0, nil // the usual case, without a look at each
	}
	for v := range d.here {
		if !v.visit.Entrance || len(v.links) > 0 {
			continue
		}
		if n++; oldest == nil || v.came.Before(oldest.came) {
			oldest = v
		}
	}
	return n, oldest
}

// leaveLocked frees the place of a visitor from outside, once.
func (d *Door) leaveLocked(v *visitor) {
	if _, ok := d.here[v]; ok {
		d.outside--
		delete(d.here, v)
	}
}

// greet refuses a handshake for any other name than that of the service the node let the device in for.
func (d *Door) greet(hello *tls.ClientHelloInfo) (*tls.Config, error) {
	v, ok := hello.Conn.(*visitor)
	if !ok || !strings.EqualFold(strings.TrimSuffix(hello.ServerName, "."), v.page.Name) {
		return nil, errors.New("another name")
	}
	certificate, err := d.certificate()
	if err != nil {
		d.logf("no certificate: %v", err)
		return nil, err
	}
	return &tls.Config{MinVersion: tls.VersionTLS12, NextProtos: []string{"h2", "http/1.1"}, Certificates: []tls.Certificate{*certificate}}, nil
}

func (d *Door) serve(w http.ResponseWriter, r *http.Request) {
	v := r.Context().Value(visitorKey{}).(*visitor)
	start, seen := time.Now(), &counted{ResponseWriter: w, status: http.StatusOK}
	who := "device " + v.visit.Device
	// Never the path, the query or a cookie: this is a log of who used which page, not of what they read there.
	defer func() {
		if who == "" { // counted instead
			return
		}
		d.logf("service %s %s: %d, %d bytes, %d ms", v.visit.Service, who, seen.status, seen.bytes, time.Since(start).Milliseconds())
	}()
	// The page as it is now: the connection may be older than a change.
	page := (*d.pages.Load())[v.visit.Service]
	host := r.Host
	if h, port, err := net.SplitHostPort(host); err == nil && port == "443" {
		host = h
	}
	// At each request: with a certificate for all the names a browser uses one connection for several of them, and does it
	// again on a connection of its own when it is told so.
	if page == nil || page.Name != v.page.Name || !strings.EqualFold(strings.TrimSuffix(host, "."), page.Name) {
		if v.visit.Entrance {
			who = ""
		}
		say(seen, r, http.StatusMisdirectedRequest, saysElsewhere)
		return
	}
	// At each request too: one connection can carry those of a browser from before its link was opened, and after it ended.
	if v.visit.Entrance {
		who = ""
		if isOwnPath(r.URL.Path) {
			d.serveOwn(seen, r, v)
			return
		}
		link, ok := d.session(v, r)
		if !ok {
			d.stranger()
			seen.Header().Set("Connection", "close")
			say(seen, r, http.StatusForbidden, saysNoLink)
			return
		}
		who = "link " + link
		// Such a script stays in the browser and stands between it and this name from then on, also before the page that takes
		// the secret of the next link.
		if r.Header.Get("Service-Worker") != "" {
			say(seen, r, http.StatusNotFound, saysUnusable)
			return
		}
	} else if r.URL.Path == linkPath && d.linked(page.ID) {
		// Somebody at home who opens the link goes to the page as the device they are.
		d.serveOwn(seen, r, v)
		return
	}
	page.serve(seen, r)
}

// counted notes what was answered.
type counted struct {
	http.ResponseWriter
	status int
	bytes  int64
}

func (c *counted) WriteHeader(status int) {
	if status >= 200 || status == http.StatusSwitchingProtocols {
		c.status = status
	} else {
		// What comes before the answer passes by answered.
		for _, name := range []string{"Set-Cookie", "Alt-Svc", "Clear-Site-Data"} {
			c.Header().Del(name)
		}
	}
	c.ResponseWriter.WriteHeader(status)
}

func (c *counted) Write(b []byte) (int, error) {
	n, err := c.ResponseWriter.Write(b)
	c.bytes += int64(n)
	return n, err
}

// Unwrap lets the proxy flush, and take the connection over for a WebSocket.
func (c *counted) Unwrap() http.ResponseWriter { return c.ResponseWriter }
