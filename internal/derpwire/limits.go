package derpwire

import (
	"container/list"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"

	"tailscale.com/envknob"
)

// Limits keep one device, or one address, from taking a relay away from everybody else.
type Limits struct {
	// BytesPerSecond is what one device may send through the relay, over all its connections; 0 is no limit. A device over
	// it is slowed down, not disconnected.
	BytesPerSecond uint64
	// PerAddress is how many connections may be open from one address (one /64 of IPv6); 0 is no limit. This computer's own
	// addresses have none: a proxy in front of the relay brings everybody from there.
	PerAddress int
	// Total is how many connections admitted devices may have open in all; 0 is no limit.
	Total int
}

// DefaultLimits leave a device 200 Mbit/s, and an office or a mobile operator behind one address room for its devices.
var DefaultLimits = Limits{BytesPerSecond: 25_000_000, PerAddress: 256, Total: 8192}

// mostWaiting is how many connections may be open that no admitted device has proved to be its own. A new one then takes
// the place of the oldest: a device needs a fraction of a second to be admitted, one that stays silent goes first. It is
// half of Total, so that the devices of a relay that has just restarted, who all come at once, do not push each other out.
func (l Limits) mostWaiting() int {
	if l.Total == 0 {
		return DefaultLimits.Total / 2
	}
	return max(1024, l.Total/2)
}

// sendQueue is how many packets the relay keeps for a device that receives more slowly than others send. Upstream keeps
// 32, less than TCP sends at once on a line with some delay, and one stream over the relay got 6 to 66 Mbit/s for it where
// it gets 350 with 512 (scripts/dev/net-bench.py, 20 ms).
const sendQueue = "512"

// setSendQueue makes upstream use sendQueue. Its environment variable is the only way in; one the operator set wins.
var setSendQueue = sync.OnceFunc(func() {
	const name = "TS_DEBUG_DERP_PER_CLIENT_SEND_QUEUE_DEPTH"
	if envknob.String(name) == "" {
		envknob.Setenv(name, sendQueue)
	}
})

// Listen applies the limits on connections to a listener. A connection over the limit of its address is closed before TLS
// begins, where it has cost next to nothing.
func (l Limits) Listen(ln net.Listener) *LimitedListener {
	return &LimitedListener{Listener: ln, limits: l, open: map[netip.Prefix]int{}}
}

// LimitedListener is a listener with Limits.
type LimitedListener struct {
	net.Listener
	limits  Limits
	refused atomic.Uint64

	mu       sync.Mutex
	open     map[netip.Prefix]int
	waiting  list.List // of *limitedConn, oldest first
	admitted int
}

// Refused is how many connections were closed for being over a limit.
func (l *LimitedListener) Refused() uint64 { return l.refused.Load() }

func (l *LimitedListener) Accept() (net.Conn, error) {
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		if conn := l.enter(c); conn != nil {
			if l.limits.BytesPerSecond > 0 {
				// A device over its rate is read more slowly. What it has already sent by then delays everything else it
				// sends, so that is kept to 80 ms' worth; a line with a longer round trip gets less than the full rate.
				limitUnread(c, int(l.limits.BytesPerSecond*80/1000))
			}
			return conn, nil
		}
		l.refused.Add(1)
		_ = c.Close()
	}
}

// enter returns nil when the address has too many connections.
func (l *LimitedListener) enter(nc net.Conn) *limitedConn {
	c := &limitedConn{Conn: nc, listener: l, from: sourceOf(nc.RemoteAddr())}
	l.mu.Lock()
	if l.limits.PerAddress > 0 && !c.from.Addr().IsLoopback() && l.open[c.from] >= l.limits.PerAddress {
		l.mu.Unlock()
		return nil
	}
	l.open[c.from]++
	c.place = l.waiting.PushBack(c)
	var oldest *limitedConn
	if l.waiting.Len() > l.limits.mostWaiting() {
		oldest = l.waiting.Front().Value.(*limitedConn)
	}
	l.mu.Unlock()
	if oldest != nil {
		l.refused.Add(1)
		_ = oldest.Close()
	}
	return c
}

type limitedConn struct {
	net.Conn
	listener *LimitedListener
	from     netip.Prefix

	// Under listener.mu.
	place            *list.Element // among the waiting
	admitted, closed bool
}

// admit counts the connection as an admitted device's. It fails when the relay has no room for one more.
func (c *limitedConn) admit() error {
	l := c.listener
	l.mu.Lock()
	defer l.mu.Unlock()
	switch {
	case c.closed:
		return net.ErrClosed
	case c.admitted:
		return nil
	case l.limits.Total > 0 && l.admitted >= l.limits.Total:
		l.refused.Add(1)
		return errRelayFull
	}
	l.waiting.Remove(c.place)
	c.admitted = true
	l.admitted++
	return nil
}

func (c *limitedConn) Close() error {
	l := c.listener
	l.mu.Lock()
	if !c.closed {
		c.closed = true
		if c.admitted {
			l.admitted--
		} else {
			l.waiting.Remove(c.place)
		}
		if l.open[c.from]--; l.open[c.from] <= 0 {
			delete(l.open, c.from)
		}
	}
	l.mu.Unlock()
	return c.Conn.Close()
}

// sourceOf is the part of an address one subscriber cannot change at will: all of an IPv4 address, the first 64 bits of an
// IPv6 one.
func sourceOf(a net.Addr) netip.Prefix {
	tcp, ok := a.(*net.TCPAddr)
	if !ok {
		return netip.Prefix{}
	}
	ip := tcp.AddrPort().Addr().Unmap().WithZone("")
	bits := 32
	switch {
	case ip == netip.IPv6Loopback():
		bits = 128
	case ip.Is6():
		bits = 64
	}
	p, _ := ip.Prefix(bits)
	return p
}
