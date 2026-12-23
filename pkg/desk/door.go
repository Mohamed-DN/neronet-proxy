package desk

import (
	"net"
	"net/netip"
	"sync"
)

// perAddress is how many connections one device may have open. A browser opens up to six, and one for the screen.
const perAddress = 16

// door hands on only the connections that may be worth something: from devices the node knows a person for, never from
// this computer itself, and not too many from one device. The others are closed without a word, before they cost
// anything.
//
// This computer is left out because its own accounts and programs would otherwise count as the person it belongs to.
type door struct {
	net.Listener
	knows func(netip.Addr) bool

	mu   sync.Mutex
	open map[netip.Addr]int
}

func (d *door) Accept() (net.Conn, error) {
	own := d.Addr().(*net.TCPAddr).AddrPort().Addr().Unmap()
	for {
		conn, err := d.Listener.Accept()
		if err != nil {
			return nil, err
		}
		from := conn.RemoteAddr().(*net.TCPAddr).AddrPort().Addr().Unmap()
		if from == own || !d.knows(from) || !d.count(from, 1) {
			conn.Close()
			continue
		}
		return &counted{Conn: conn, left: sync.OnceFunc(func() { d.count(from, -1) })}, nil
	}
}

func (d *door) count(from netip.Addr, by int) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	if by > 0 && d.open[from] >= perAddress {
		return false
	}
	if d.open[from] += by; d.open[from] == 0 {
		delete(d.open, from)
	}
	return true
}

type counted struct {
	net.Conn
	left func()
}

func (c *counted) Close() error {
	c.left()
	return c.Conn.Close()
}
