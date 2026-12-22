package derpwire

import (
	"net"
	"net/netip"
	"sync"
	"sync/atomic"

	"tailscale.com/envknob"
)

// Limits keep one device, or one address, from taking a relay away from everybody else.
type Limits struct {
	// BytesPerSecond is what one device may send through the relay; 0 is no limit. A device over it is slowed down, not
	// disconnected.
	BytesPerSecond uint64
	// PerAddress and Total are how many connections may be open from one address (one /64 of IPv6) and in all; 0 is no limit.
	PerAddress, Total int
}

// DefaultLimits leave a device 200 Mbit/s, and an office or a mobile operator behind one address room for its devices.
var DefaultLimits = Limits{BytesPerSecond: 25_000_000, PerAddress: 256, Total: 8192}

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

// Listen applies the limits on connections to a listener. A connection over a limit is closed before TLS begins, where it
// has cost next to nothing.
func (l Limits) Listen(ln net.Listener) *LimitedListener {
	return &LimitedListener{Listener: ln, limits: l, open: map[netip.Prefix]int{}}
}

// LimitedListener is a listener with Limits.
type LimitedListener struct {
	net.Listener
	limits  Limits
	refused atomic.Uint64

	mu    sync.Mutex
	open  map[netip.Prefix]int
	total int
}

// Refused is how many connections were closed for being over a limit.
func (l *LimitedListener) Refused() uint64 { return l.refused.Load() }

func (l *LimitedListener) Accept() (net.Conn, error) {
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		from := sourceOf(c.RemoteAddr())
		if l.enter(from) {
			if l.limits.BytesPerSecond > 0 {
				// A device over its rate is read more slowly. What it has already sent by then delays everything else it
				// sends, so that is kept to 80 ms' worth; a line with a longer round trip gets less than the full rate.
				limitUnread(c, int(l.limits.BytesPerSecond*80/1000))
			}
			return &limitedConn{Conn: c, leave: sync.OnceFunc(func() { l.leave(from) })}, nil
		}
		l.refused.Add(1)
		_ = c.Close()
	}
}

func (l *LimitedListener) enter(from netip.Prefix) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if (l.limits.Total > 0 && l.total >= l.limits.Total) || (l.limits.PerAddress > 0 && l.open[from] >= l.limits.PerAddress) {
		return false
	}
	l.total++
	l.open[from]++
	return true
}

func (l *LimitedListener) leave(from netip.Prefix) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.total--
	if l.open[from]--; l.open[from] <= 0 {
		delete(l.open, from)
	}
}

type limitedConn struct {
	net.Conn
	leave func()
}

func (c *limitedConn) Close() error {
	c.leave()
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
	if ip.Is6() {
		bits = 64
	}
	p, _ := ip.Prefix(bits)
	return p
}
