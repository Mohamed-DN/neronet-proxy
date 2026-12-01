// Package sockmark gives every socket the service opens one packet mark, so that a firewall can tell the
// service's own traffic (its tunnel transport, the control plane, the relays, its DNS) from everybody
// else's. The kill switch accepts that mark and nothing else of root: a program of another user, or another
// root process, that is not marked cannot leave while it is armed.
//
// Setting a mark needs CAP_NET_ADMIN, so a process that has it can imitate the mark; that is what the mark
// protects against least, and it is said so where the kill switch is documented.
package sockmark

import (
	"net"
	"sync/atomic"
	"syscall"
)

var mark atomic.Uint32

// ServiceMark is the mark the app service puts on its own sockets.
const ServiceMark uint32 = 0x4e45

// Set makes every socket opened through this package from now on carry m; 0 means none.
func Set(m uint32) { mark.Store(m) }

// Get is the mark in force.
func Get() uint32 { return mark.Load() }

// Control is a net.Dialer / net.ListenConfig Control function that applies the mark.
func Control(network, address string, c syscall.RawConn) error {
	if err := protect(c); err != nil {
		return err
	}
	if err := controlBound(network, address, c); err != nil {
		return err
	}
	m := Get()
	if m == 0 {
		return nil
	}
	return setMark(c, m)
}

// Dialer is a net.Dialer whose sockets carry the mark.
func Dialer() *net.Dialer { return &net.Dialer{Control: Control} }

// ListenUDP is net.ListenUDP with the mark.
func ListenUDP(network string, laddr *net.UDPAddr) (*net.UDPConn, error) {
	lc := net.ListenConfig{Control: Control}
	addr := ""
	if laddr != nil {
		addr = laddr.String()
	}
	pc, err := lc.ListenPacket(nil2ctx(), network, addr)
	if err != nil {
		return nil, err
	}
	return pc.(*net.UDPConn), nil
}

// DialUDP is net.DialUDP with the mark.
func DialUDP(network string, laddr, raddr *net.UDPAddr) (*net.UDPConn, error) {
	d := net.Dialer{Control: Control}
	if laddr != nil {
		d.LocalAddr = laddr
	}
	c, err := d.DialContext(nil2ctx(), network, raddr.String())
	if err != nil {
		return nil, err
	}
	return c.(*net.UDPConn), nil
}
