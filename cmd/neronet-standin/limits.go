package main

import (
	"bufio"
	"errors"
	"net"
	"net/netip"
	"strings"
	"sync"
	"time"
)

// source is the part of an address one subscriber cannot change at will: all of an IPv4 address, the first 64 bits of an
// IPv6 one.
func source(a net.Addr) netip.Prefix {
	ap, err := netip.ParseAddrPort(a.String())
	if err != nil {
		return netip.Prefix{}
	}
	ip := ap.Addr().Unmap().WithZone("")
	bits := ip.BitLen()
	if ip.Is6() && !ip.IsLoopback() {
		bits = 64
	}
	p, _ := ip.Prefix(bits)
	return p
}

// shared says that many callers may come from here: a router on this computer that does not tell them apart brings them all
// from 127.0.0.1. neronet-443-swap brings each from another address in 127.0.0.0/8, and nobody from this one.
func shared(p netip.Prefix) bool {
	return p.Addr() == netip.AddrFrom4([4]byte{127, 0, 0, 1}) || p.Addr() == netip.IPv6Loopback()
}

// allowance is so many at once, refilled over a time.
type allowance struct {
	most int
	over time.Duration
}

type bucket struct {
	level float64
	at    time.Time
}

func (b *bucket) take(a allowance, now time.Time) bool {
	b.level = min(float64(a.most), b.level+float64(a.most)*max(0, now.Sub(b.at).Seconds())/a.over.Seconds())
	b.at = now
	if b.level < 1 {
		return false
	}
	b.level--
	return true
}

// addressesKept bounds the memory of a limiter. Whoever comes when it is full shares one bucket with the other newcomers.
const addressesKept = 4096

// limiter counts for each address and for all together. A shared address has only the limit for
// all.
type limiter struct {
	each, all allowance

	mu     sync.Mutex
	from   map[netip.Prefix]*bucket
	others bucket
	total  bucket
}

func newLimiter(each, all allowance) *limiter {
	return &limiter{each: each, all: all, from: map[netip.Prefix]*bucket{}, others: bucket{level: float64(each.most)}, total: bucket{level: float64(all.most)}}
}

func (l *limiter) take(from netip.Prefix, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !shared(from) {
		b := l.from[from]
		if b == nil && len(l.from) >= addressesKept {
			for k, old := range l.from {
				if now.Sub(old.at) >= l.each.over {
					delete(l.from, k)
				}
			}
		}
		switch {
		case b != nil:
		case len(l.from) >= addressesKept:
			b = &l.others
		default:
			b = &bucket{level: float64(l.each.most), at: now}
			l.from[from] = b
		}
		if !b.take(l.each, now) {
			return false
		}
	}
	return l.total.take(l.all, now)
}

// giveBack returns what an attempt took that was in order.
func (l *limiter) giveBack(from netip.Prefix) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if b := l.from[from]; b != nil {
		b.level++
	}
	l.total.level++
}

const (
	connectionsPerAddress = 64
	connectionsInAll      = 768
	proxyHeaderTime       = 5 * time.Second
)

// limitedListener bounds the open connections before TLS begins, where one too many has cost next to nothing. With proxy
// set, a router on this computer says first whom it brings (PROXY protocol, version 1).
type limitedListener struct {
	net.Listener
	proxy bool

	mu    sync.Mutex
	open  map[netip.Prefix]int
	total int

	ready chan net.Conn
	done  chan struct{}
	once  sync.Once
}

func limitListener(ln net.Listener, proxy bool) *limitedListener {
	l := &limitedListener{Listener: ln, proxy: proxy, open: map[netip.Prefix]int{}, ready: make(chan net.Conn), done: make(chan struct{})}
	if proxy {
		go l.meet()
	}
	return l
}

func (l *limitedListener) Accept() (net.Conn, error) {
	if l.proxy {
		select {
		case c := <-l.ready:
			return c, nil
		case <-l.done:
			return nil, net.ErrClosed
		}
	}
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		if c := l.enter(c); c != nil && c.count() {
			return c, nil
		}
	}
}

func (l *limitedListener) Close() error {
	l.once.Do(func() { close(l.done) })
	return l.Listener.Close()
}

// meet reads the first line of each connection beside the others.
func (l *limitedListener) meet() {
	for {
		nc, err := l.Listener.Accept()
		if err != nil {
			select {
			case <-l.done:
				return
			case <-time.After(50 * time.Millisecond):
				if errors.Is(err, net.ErrClosed) {
					_ = l.Close()
					return
				}
				continue
			}
		}
		c := l.enter(nc)
		if c == nil {
			continue
		}
		go func() {
			if !c.readProxy() || !c.count() {
				_ = c.Close()
				return
			}
			select {
			case l.ready <- c:
			case <-l.done:
				_ = c.Close()
			}
		}()
	}
}

func (l *limitedListener) enter(nc net.Conn) *limitedConn {
	l.mu.Lock()
	if l.total >= connectionsInAll {
		l.mu.Unlock()
		_ = nc.Close()
		return nil
	}
	l.total++
	l.mu.Unlock()
	return &limitedConn{Conn: nc, listener: l, remote: nc.RemoteAddr()}
}

type limitedConn struct {
	net.Conn
	listener *limitedListener
	remote   net.Addr

	// Under listener.mu.
	counted, closed bool
}

func (c *limitedConn) RemoteAddr() net.Addr { return c.remote }

// count adds the connection to those of its address, or closes it when that has too many.
func (c *limitedConn) count() bool {
	l, from := c.listener, source(c.remote)
	l.mu.Lock()
	if !shared(from) && l.open[from] >= connectionsPerAddress {
		l.mu.Unlock()
		_ = c.Close()
		return false
	}
	l.open[from]++
	c.counted = true
	l.mu.Unlock()
	return true
}

func (c *limitedConn) Close() error {
	l, from := c.listener, source(c.remote)
	l.mu.Lock()
	if !c.closed {
		c.closed = true
		l.total--
		if c.counted {
			if l.open[from]--; l.open[from] <= 0 {
				delete(l.open, from)
			}
		}
	}
	l.mu.Unlock()
	return c.Conn.Close()
}

// readProxy reads "PROXY TCP4 <from> <to> <port> <port>\r\n", byte by byte since what follows belongs to TLS.
func (c *limitedConn) readProxy() bool {
	if !shared(source(c.remote)) {
		return false
	}
	_ = c.Conn.SetReadDeadline(time.Now().Add(proxyHeaderTime))
	line := make([]byte, 0, 108)
	one := bufio.NewReaderSize(oneByte{c.Conn}, 16)
	for !strings.HasSuffix(string(line), "\r\n") {
		b, err := one.ReadByte()
		if err != nil || len(line) >= 107 {
			return false
		}
		line = append(line, b)
	}
	_ = c.Conn.SetReadDeadline(time.Time{})
	f := strings.Fields(string(line))
	if len(f) != 6 || f[0] != "PROXY" || f[1] != "TCP4" && f[1] != "TCP6" {
		return false
	}
	from, err := netip.ParseAddrPort(net.JoinHostPort(f[2], f[4]))
	if err != nil {
		return false
	}
	c.remote = net.TCPAddrFromAddrPort(from)
	return true
}

type oneByte struct{ net.Conn }

func (o oneByte) Read(p []byte) (int, error) { return o.Conn.Read(p[:1]) }
