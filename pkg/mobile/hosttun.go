package mobile

import (
	"errors"
	"os"
	"sync"
	"sync/atomic"

	"golang.zx2c4.com/wireguard/tun"
)

// headroom is left before every packet handed to or taken from the device: a device that carries a virtio
// header (a kernel TUN with offloads) needs room for it, and one that does not ignores it.
const headroom = 16

// hostTUN is the interface the Android VpnService made, as the node uses it. It owns the real device (made
// from the descriptor the service handed over) for the whole of one VPN session and lends it to the node in
// sessions: the connection order may bring the node up on one path, stop it and bring it up on the next,
// and the interface must not go away in between (the app would lose its VPN). One goroutine reads the real
// device for good; what it reads goes to the DNS responder first, and to the node's session if it is not a
// mesh DNS query.
type hostTUN struct {
	dev  tun.Device
	mtu  int
	name string
	dns  *meshDNS

	pkts chan []byte // packets for the node, as read from the device
	done chan struct{}

	mu      sync.Mutex
	current *hostSession
	closed  bool

	readErr   atomic.Value // error that ended the reader
	onClosed  func()       // told once when the device ends by itself (the system took the VPN away)
	closeOnce sync.Once
}

func newHostTUN(dev tun.Device, mtu int, dns *meshDNS) *hostTUN {
	name, _ := dev.Name()
	return &hostTUN{dev: dev, mtu: mtu, name: name, dns: dns, pkts: make(chan []byte, 256), done: make(chan struct{})}
}

// start begins reading the device. onClosed is told, once, when the device ends by itself.
func (h *hostTUN) start(onClosed func()) {
	h.onClosed = onClosed
	go h.pump()
}

// pump reads the real device until it ends.
func (h *hostTUN) pump() {
	batch := h.dev.BatchSize()
	if batch < 1 {
		batch = 1
	}
	size := 2048
	if batch > 1 {
		size = 65536 // a device with offloads may hand over merged segments
	}
	bufs := make([][]byte, batch)
	sizes := make([]int, batch)
	for i := range bufs {
		bufs[i] = make([]byte, headroom+size)
	}
	for {
		n, err := h.dev.Read(bufs, sizes, headroom)
		for i := 0; i < n; i++ {
			pkt := bufs[i][headroom : headroom+sizes[i]]
			if h.dns != nil && h.dns.handle(pkt, h.reply) {
				continue
			}
			cp := make([]byte, len(pkt))
			copy(cp, pkt)
			select {
			case h.pkts <- cp:
			case <-h.done:
				return
			default:
				// The node is not reading (between two sessions) or is behind: a dropped packet is what a
				// congested link does, and TCP above recovers.
			}
		}
		if err != nil {
			h.readErr.Store(err)
			h.end()
			return
		}
	}
}

// end is the reader's way out: the device is gone, so whoever reads from a session is told, and the app too.
func (h *hostTUN) end() {
	h.mu.Lock()
	already := h.closed
	h.mu.Unlock()
	h.closeOnce.Do(func() { close(h.done) })
	if !already && h.onClosed != nil {
		go h.onClosed()
	}
}

// reply writes a packet built here (a DNS answer) into the device, towards the apps.
func (h *hostTUN) reply(pkt []byte) {
	buf := make([]byte, headroom+len(pkt))
	copy(buf[headroom:], pkt)
	_, _ = h.dev.Write([][]byte{buf}, headroom)
}

// Session lends the device to one node run. A session still open is ended first: only one node runs at a time.
func (h *hostTUN) Session() (tun.Device, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return nil, errors.New("the VPN interface is closed")
	}
	if h.current != nil {
		h.current.Close()
	}
	s := &hostSession{h: h, closed: make(chan struct{}), events: make(chan tun.Event, 1)}
	h.current = s
	return s, nil
}

// Close ends the VPN session's device for good: the descriptor is closed, which takes the interface down.
func (h *hostTUN) Close() error {
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return nil
	}
	h.closed = true
	cur := h.current
	h.mu.Unlock()
	if cur != nil {
		cur.Close()
	}
	h.closeOnce.Do(func() { close(h.done) })
	return h.dev.Close()
}

// Alive says whether the device still carries packets.
func (h *hostTUN) Alive() bool {
	select {
	case <-h.done:
		return false
	default:
		return true
	}
}

// hostSession is the tun.Device the node sees. Closing it never closes the real device.
type hostSession struct {
	h      *hostTUN
	closed chan struct{}
	events chan tun.Event
	once   sync.Once
}

func (s *hostSession) File() *os.File { return nil }

func (s *hostSession) MTU() (int, error) { return s.h.mtu, nil }

func (s *hostSession) Name() (string, error) { return s.h.name, nil }

func (s *hostSession) Events() <-chan tun.Event { return s.events }

func (s *hostSession) BatchSize() int { return 1 }

func (s *hostSession) Read(bufs [][]byte, sizes []int, offset int) (int, error) {
	select {
	case pkt := <-s.h.pkts:
		sizes[0] = copy(bufs[0][offset:], pkt)
		return 1, nil
	case <-s.closed:
		return 0, os.ErrClosed
	case <-s.h.done:
		return 0, os.ErrClosed
	}
}

func (s *hostSession) Write(bufs [][]byte, offset int) (int, error) {
	select {
	case <-s.closed:
		return 0, os.ErrClosed
	default:
	}
	// The device was created with the host's BatchSize; write what the node gives, with the headroom it left.
	return s.h.dev.Write(bufs, offset)
}

func (s *hostSession) Close() error {
	s.once.Do(func() {
		close(s.closed)
		close(s.events)
	})
	return nil
}
