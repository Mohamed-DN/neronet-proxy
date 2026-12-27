package meshnode

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
	"github.com/sovereign/proxy/v4/pkg/entrance"
)

// The entrance for visitors from the internet (ADR 0092), the side of the node it stands beside. The entrance is another
// process, with an account of its own, that strangers talk to. It says a name; which pages there are, and where, is known
// here alone, and this node dials them through the mesh. The door at the other end ends TLS and asks for the link.

// WebEntranceCapability tells the control plane that this node has an entrance beside it.
const WebEntranceCapability = "web-entrance-v1"

const (
	// maxGuests are the visitors of an entrance at one time.
	maxGuests = 1024
	// maxEntrancePages is as many as the contract allows.
	maxEntrancePages = 256
	wishPatience     = 5 * time.Second
	pagePatience     = 10 * time.Second
)

// gate takes the visitors of the entrance. Nil on a node without one.
type gate struct {
	socket, group string
	dial          func(ctx context.Context, network, address string) (net.Conn, error)

	mu     sync.Mutex
	pages  map[string]netip.AddrPort
	open   net.Listener // there only while there are pages
	guests map[*guest]struct{}
	closed bool
	said   string
}

type guest struct {
	name string // empty until it has said one
	at   netip.AddrPort
	ends []io.Closer
	stop context.CancelFunc
}

func newGate(socket, group string, dial func(ctx context.Context, network, address string) (net.Conn, error)) (*gate, error) {
	if !filepath.IsAbs(socket) {
		return nil, errors.New("the path of its socket has to be absolute")
	}
	return &gate{socket: socket, group: group, dial: dial, guests: map[*guest]struct{}{}}, nil
}

// set puts the pages in force. Visitors of one that went, or has another address, are sent away, and without any page
// there is no socket either.
func (g *gate) set(pages []control.EntrancePage) {
	if g == nil {
		return
	}
	next := map[string]netip.AddrPort{}
	for _, p := range pages[:min(len(pages), maxEntrancePages)] {
		at, err := netip.ParseAddr(p.Address)
		// Only into the mesh and only to a door: the control plane must not be able to lead strangers anywhere else.
		if err != nil || !dataplane.ServicePool.Contains(at) || p.Port != 443 || p.Name == "" || entrance.PlainName(p.Name) != p.Name {
			log.Printf("[SOVEREIGN-NODE] Entrance: %q at %q, port %d, is no page of the mesh, not opened", p.Name, p.Address, p.Port)
			continue
		}
		next[p.Name] = netip.AddrPortFrom(at, p.Port)
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	g.pages = next
	for v := range g.guests {
		if v.name != "" && next[v.name] != v.at || len(next) == 0 {
			g.endLocked(v)
		}
	}
	g.settleLocked()
}

// settle tries again to open a socket that could not be opened. For the watch of the netmap's age.
func (g *gate) settle() {
	if g == nil {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	g.settleLocked()
}

func (g *gate) settleLocked() {
	want := len(g.pages) > 0 && !g.closed
	switch {
	case !want && g.open != nil:
		_ = os.Remove(g.socket)
		_ = g.open.Close()
		g.open = nil
		log.Printf("[SOVEREIGN-NODE] Entrance: closed, no page is open to visitors from the internet")
	case want && g.open == nil:
		l, err := listenWhois(g.socket, g.group, 0)
		if err != nil {
			if g.said != err.Error() {
				g.said = err.Error()
				log.Printf("[SOVEREIGN-NODE] Entrance: its socket cannot be opened, trying again: %v", err)
			}
			return
		}
		g.open, g.said = l, ""
		log.Printf("[SOVEREIGN-NODE] Entrance: open to visitors from the internet who have a link")
		go g.take(l)
	}
}

func (g *gate) close() {
	if g == nil {
		return
	}
	g.mu.Lock()
	g.closed = true
	g.mu.Unlock()
	g.set(nil)
}

func (g *gate) take(l net.Listener) {
	for {
		c, err := l.Accept()
		if errors.Is(err, net.ErrClosed) {
			return
		}
		if err != nil {
			time.Sleep(100 * time.Millisecond)
			continue
		}
		v, ctx := g.come(c)
		if v == nil {
			_ = c.Close()
			continue
		}
		go func() {
			defer g.end(v)
			g.serve(ctx, v, c)
		}()
	}
}

func (g *gate) come(c net.Conn) (*guest, context.Context) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.open == nil || len(g.guests) >= maxGuests {
		return nil, nil
	}
	ctx, stop := context.WithCancel(context.Background())
	v := &guest{ends: []io.Closer{c}, stop: stop}
	g.guests[v] = struct{}{}
	return v, ctx
}

func (g *gate) end(v *guest) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.endLocked(v)
}

func (g *gate) endLocked(v *guest) {
	delete(g.guests, v)
	v.stop()
	for _, e := range v.ends {
		_ = e.Close()
	}
	v.ends = nil
}

// where is the address of the page a visitor asks for, if it is one of those.
func (g *gate) where(v *guest, name string) (netip.AddrPort, bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	at, ok := g.pages[name]
	if ok {
		v.name, v.at = name, at
	}
	return at, ok
}

// join adds the way to the page, or closes it when the visitor was sent away meanwhile.
func (g *gate) join(v *guest, end io.Closer) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if _, ok := g.guests[v]; !ok {
		_ = end.Close()
		return false
	}
	v.ends = append(v.ends, end)
	return true
}

func (g *gate) serve(ctx context.Context, v *guest, c net.Conn) {
	_ = c.SetReadDeadline(time.Now().Add(wishPatience))
	in := bufio.NewReaderSize(c, entrance.WishLimit)
	line, err := in.ReadSlice('\n')
	if err != nil {
		return
	}
	var wish entrance.Wish
	strict := json.NewDecoder(bytes.NewReader(line))
	strict.DisallowUnknownFields()
	if strict.Decode(&wish) != nil || !wish.From.IsValid() {
		return
	}
	at, ok := g.where(v, wish.Name)
	if !ok {
		return
	}
	dialling, stop := context.WithTimeout(ctx, pagePatience)
	page, err := g.dial(dialling, "tcp", at.String())
	stop()
	if err != nil || !g.join(v, page) {
		return
	}
	entrance.Pipe(&readFirst{c, in}, page, entrance.Idle)
}

// readFirst is a connection of which a part has been read into a buffer.
type readFirst struct {
	net.Conn
	in *bufio.Reader
}

func (r *readFirst) Read(b []byte) (int, error) { return r.in.Read(b) }

func (r *readFirst) CloseWrite() error {
	if h, ok := r.Conn.(interface{ CloseWrite() error }); ok {
		return h.CloseWrite()
	}
	return errors.ErrUnsupported
}

// UseEntrance lets the entrance of this computer bring visitors. Called once, before the first document is applied.
func (m *netmapManager) UseEntrance(socket, group string, hasDoor bool) error {
	if socket == "" {
		return nil
	}
	if m.dev == nil {
		return errors.New("it needs the data plane")
	}
	if hasDoor {
		return errors.New("this computer has the door. Whoever has the entrance must not be able to read what passes, so it belongs on another one")
	}
	g, err := newGate(socket, group, m.dev.DialContext)
	if err != nil {
		return err
	}
	m.entrance = g
	return nil
}
