// Package entrance is where visitors from the internet arrive who have a link to a page of somebody's home (ADR 0092).
//
// It stands on a rented server, so it is built to know nothing. TLS ends at the door in the home: the entrance reads the
// name in the first message, which is sent in the clear, and passes bytes on. It has no key, no certificate, no list of the
// pages and no word with the console. It hands each connection to the node beside it over a unix socket, after one line
// with the name and where the visitor comes from. The node knows the pages and dials them itself, so whoever took this
// program over could ask for the names that anybody can ask for, and for nothing else.
//
// What it does not take is closed without an answer, not even an alert of TLS.
package entrance

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/netip"
	"sync"
	"time"
)

// Wish is the line before the bytes of a visitor, in JSON.
type Wish struct {
	Name string     `json:"name"`
	From netip.Addr `json:"from"`
}

// WishLimit is the longest line.
const WishLimit = 512

const (
	maxInAll = 1024
	// maxReading are those of whom it is not known yet what they want, maxLong those of them with a long first message.
	maxReading = 256
	maxLong    = 32
	// maxFromOne is for one address, or one network of a home for IPv6. A browser has one connection, or six at an older
	// program, and a family shares an address.
	maxFromOne    = 64
	helloPatience = 5 * time.Second
	nodePatience  = 5 * time.Second
	saidEvery     = time.Minute
)

// Entrance passes visitors on to a node.
type Entrance struct {
	// Node is the socket of the node. It is there only while the node has pages to pass visitors on to.
	Node string
	Logf func(format string, args ...any)

	mu            sync.Mutex
	from          map[netip.Prefix]int
	all, reading  int
	long          int
	failed        int
	failedAt      time.Time
	idle, patient time.Duration // of a test
}

// visitorOf is what the places of one visitor are counted by. Whoever has IPv6 has at least a whole /64 to come from.
func visitorOf(a netip.Addr) netip.Prefix {
	a = a.Unmap().WithZone("")
	bits := a.BitLen()
	if a.Is6() {
		bits = 64
	}
	p, _ := a.Prefix(bits)
	return p
}

// Serve takes visitors until ctx ends.
func (e *Entrance) Serve(ctx context.Context, at net.Listener) error {
	stop := context.AfterFunc(ctx, func() { _ = at.Close() })
	defer stop()
	var pause time.Duration
	for {
		c, err := at.Accept()
		if ctx.Err() != nil {
			if err == nil {
				_ = c.Close()
			}
			return nil
		}
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return err
			}
			// Too many open files, or a visitor that hung up at once.
			pause = min(max(2*pause, 5*time.Millisecond), time.Second)
			select {
			case <-time.After(pause):
			case <-ctx.Done():
			}
			continue
		}
		pause = 0
		who, err := netip.ParseAddrPort(c.RemoteAddr().String())
		if err != nil || !e.take(visitorOf(who.Addr())) {
			_ = c.Close()
			continue
		}
		go func() {
			defer e.leave(visitorOf(who.Addr()))
			defer context.AfterFunc(ctx, func() { _ = c.Close() })()
			defer func() { _ = c.Close() }()
			e.visit(ctx, c, who.Addr().Unmap())
		}()
	}
}

func (e *Entrance) take(visitor netip.Prefix) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.all >= maxInAll || e.reading >= maxReading || e.from[visitor] >= maxFromOne {
		return false
	}
	if e.from == nil {
		e.from = map[netip.Prefix]int{}
	}
	e.all, e.reading, e.from[visitor] = e.all+1, e.reading+1, e.from[visitor]+1
	return true
}

func (e *Entrance) leave(visitor netip.Prefix) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.all--
	if e.from[visitor]--; e.from[visitor] == 0 {
		delete(e.from, visitor)
	}
}

func (e *Entrance) visit(ctx context.Context, c net.Conn, from netip.Addr) {
	name, seen, err := e.hello(c)
	if err != nil {
		return
	}
	line, err := json.Marshal(Wish{Name: name, From: from})
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, nodePatience)
	defer cancel()
	node, err := (&net.Dialer{}).DialContext(ctx, "unix", e.Node)
	if err != nil {
		e.unanswered(err)
		return
	}
	_ = node.SetWriteDeadline(time.Now().Add(nodePatience))
	if _, err := node.Write(append(append(line, '\n'), seen...)); err != nil {
		_ = node.Close() // it does not know the name
		return
	}
	idle := e.idle
	if idle == 0 {
		idle = Idle
	}
	Pipe(c, node, idle)
}

// hello reads what a visitor wants, within the time and the memory there is for one.
func (e *Entrance) hello(c net.Conn) (string, []byte, error) {
	isLong := false
	defer func() {
		e.mu.Lock()
		defer e.mu.Unlock()
		e.reading--
		if isLong {
			e.long--
		}
	}()
	patience := e.patient
	if patience == 0 {
		patience = helloPatience
	}
	_ = c.SetReadDeadline(time.Now().Add(patience))
	return readHello(c, func() bool {
		e.mu.Lock()
		defer e.mu.Unlock()
		if e.long >= maxLong {
			return false
		}
		e.long++
		isLong = true
		return true
	})
}

// unanswered says that the node was not there. One line in a while, for anybody can cause it, and without who came for what.
func (e *Entrance) unanswered(err error) {
	e.mu.Lock()
	e.failed++
	n, say := e.failed, time.Since(e.failedAt) >= saidEvery
	if say {
		e.failed, e.failedAt = 0, time.Now()
	}
	e.mu.Unlock()
	if say && e.Logf != nil {
		e.Logf("closed because the node takes no visitors (it does while there are links): %d since the last such line, %v", n, err)
	}
}
