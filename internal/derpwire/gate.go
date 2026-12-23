package derpwire

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/http"
	"slices"
	"sync"
	"time"

	"tailscale.com/derp"
)

// The gate stands between the clients and the upstream DERP server, and reads the frames a client sends as they pass. The
// server limits each connection; a device is a key, and may open several.
const (
	// largestPacket is more than WireGuard makes at any MTU of ours. Upstream takes 64 KiB, and its queues hold hundreds.
	largestPacket = 2048
	// connectionsPerKey leaves room for connections a device lost by changing network, which take minutes to be noticed.
	connectionsPerKey = 4

	frameHeader = 5
)

var (
	errLargeFrame = errors.New("DERP: frame larger than any WireGuard packet")
	errRelayFull  = errors.New("DERP: relay full")
)

type gate struct {
	rate    float64 // bytes a second for one device, 0 is no limit
	mu      sync.Mutex
	devices map[[32]byte]*device
}

// device is what the connections of one key share.
type device struct {
	open   []*gatedConn // oldest first
	bucket bucket
}

func newGate(bytesPerSecond uint64) *gate {
	return &gate{rate: float64(bytesPerSecond), devices: map[[32]byte]*device{}}
}

func (g *gate) enter(c *gatedConn) error {
	g.mu.Lock()
	if c.closed {
		g.mu.Unlock()
		return net.ErrClosed
	}
	d := g.devices[c.key]
	if d == nil {
		d = &device{bucket: bucket{rate: g.rate, level: g.rate / 2, at: time.Now()}}
		g.devices[c.key] = d
	}
	d.open = append(d.open, c)
	// They leave the list here and not when they have closed, or those that come meanwhile would pick the same ones.
	tooMany := slices.Clone(d.open[:max(0, len(d.open)-connectionsPerKey)])
	d.open = slices.Delete(d.open, 0, len(tooMany))
	c.device = d
	g.mu.Unlock()
	for _, old := range tooMany {
		go old.Close() // it may wait for a write to a dead connection
	}
	return nil
}

func (g *gate) leave(c *gatedConn) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if !c.closed {
		c.closed = true
		close(c.done)
	}
	d := c.device
	if d == nil {
		return
	}
	if i := slices.Index(d.open, c); i >= 0 {
		d.open = slices.Delete(d.open, i, i+1)
	}
	g.forget(c.key, d)
}

// forget drops a device without connections, once its allowance is full again: one that comes back earlier finds what it
// had left. Called with g.mu held.
func (g *gate) forget(k [32]byte, d *device) {
	if len(d.open) > 0 || g.devices[k] != d {
		return
	}
	if wait := d.bucket.full(time.Now()); wait > 0 {
		time.AfterFunc(wait, func() {
			g.mu.Lock()
			defer g.mu.Unlock()
			g.forget(k, d)
		})
		return
	}
	delete(g.devices, k)
}

// bucket holds half a second's worth, so that a page or a small file is not slowed down at all.
type bucket struct {
	rate  float64
	mu    sync.Mutex
	level float64
	at    time.Time
}

// take pays for n bytes and returns how long to wait before reading more.
func (b *bucket) take(n int, now time.Time) time.Duration {
	if b.rate <= 0 {
		return 0
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.level = min(b.rate/2, b.level+b.rate*now.Sub(b.at).Seconds()) - float64(n)
	b.at = now
	if b.level >= 0 {
		return 0
	}
	return time.Duration(-b.level / b.rate * float64(time.Second))
}

// full returns how long the bucket takes to fill up when nothing more is taken.
func (b *bucket) full(now time.Time) time.Duration {
	if b.rate <= 0 {
		return 0
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.at.Add(time.Duration((b.rate/2 - b.level) / b.rate * float64(time.Second))).Sub(now)
}

// gatedConn is a client's connection after TLS.
type gatedConn struct {
	net.Conn
	in     io.Reader
	gate   *gate
	admit  func() error
	key    [32]byte
	keyLen int
	device *device
	closed bool // under gate.mu
	done   chan struct{}

	header    [frameHeader]byte
	headerLen int
	body      int // bytes left of the current frame
	first     bool
	wait      time.Duration
}

// Read passes on what the client sent.
//
// The server reads on after a client's first frame, its identity, only once it has accepted the proof in it and the
// admission list has the key. That is where the connection begins to count as the device's.
func (c *gatedConn) Read(p []byte) (int, error) {
	if !c.first && c.keyLen == len(c.key) && c.body == 0 && c.device == nil {
		if err := c.admit(); err != nil {
			return 0, err
		}
		if err := c.gate.enter(c); err != nil {
			return 0, err
		}
	}
	if c.wait > 0 {
		select {
		case <-time.After(c.wait):
		case <-c.done:
			return 0, net.ErrClosed
		}
		c.wait = 0
	}
	n, err := c.in.Read(p)
	n, frameErr := c.frames(p[:n])
	if frameErr != nil {
		return 0, frameErr
	}
	return n, err
}

// frames follows the frames in b, and returns how much of b the server may have now.
func (c *gatedConn) frames(b []byte) (int, error) {
	if c.device != nil {
		c.wait = c.device.bucket.take(len(b), time.Now())
	}
	for i := 0; i < len(b); {
		if c.body > 0 {
			part := b[i:min(len(b), i+c.body)]
			if c.first && c.keyLen < len(c.key) {
				c.keyLen += copy(c.key[c.keyLen:], part)
			}
			i += len(part)
			c.body -= len(part)
			if c.body == 0 && c.first {
				c.first = false
				if i < len(b) {
					c.in = io.MultiReader(bytes.NewReader(bytes.Clone(b[i:])), c.in)
				}
				return i, nil
			}
			continue
		}
		c.header[c.headerLen] = b[i]
		c.headerLen++
		i++
		if c.headerLen < frameHeader {
			continue
		}
		c.headerLen = 0
		size := binary.BigEndian.Uint32(c.header[1:])
		if c.first {
			// The server checks the frame itself; it only has to have an end.
			c.body = int(min(size, 1<<20))
			continue
		}
		if size > largestPacket+derp.KeyLen {
			return 0, errLargeFrame
		}
		c.body = int(size)
	}
	return len(b), nil
}

func (c *gatedConn) Close() error {
	c.gate.leave(c)
	return c.Conn.Close()
}

// gatedWriter gives the DERP handler a gated connection when it takes over the HTTP one.
type gatedWriter struct {
	http.ResponseWriter
	gate *gate
}

func (w gatedWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	h, ok := w.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, errors.New("DERP: connection cannot be taken over")
	}
	nc, rw, err := h.Hijack()
	if err != nil {
		return nil, nil, err
	}
	c := &gatedConn{Conn: nc, in: nc, gate: w.gate, first: true, done: make(chan struct{}), admit: func() error { return nil }}
	// What the HTTP server had read already comes first.
	if n := rw.Reader.Buffered(); n > 0 {
		c.in = io.MultiReader(io.LimitReader(rw.Reader, int64(n)), nc)
	}
	// The listener's connection is under the TLS one.
	if t, ok := nc.(interface{ NetConn() net.Conn }); ok {
		if l, ok := t.NetConn().(*limitedConn); ok {
			c.admit = l.admit
		}
	}
	return c, bufio.NewReadWriter(bufio.NewReader(c), rw.Writer), nil
}
