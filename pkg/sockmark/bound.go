package sockmark

import (
	"net"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
)

// Keeping the service's own sockets out of a full-tunnel exit where there is no packet mark to route by (Windows and
// macOS). While an exit is on, the whole computer is routed into the tunnel interface; the service's own traffic (the
// transport to the exit and the peers, the control plane, the relays, the resolver of the service) must still leave
// by the real network interface. Each of those sockets is therefore tied to that interface (IP_UNICAST_IF on Windows,
// IP_BOUND_IF on macOS), which makes the system look its route up on that interface alone. No route of the real
// network is copied or pinned, so a peer whose address changes, or a relay that is added, needs nothing.
//
// A destination on this computer (loopback, or an address of one of its own interfaces) is never tied: it is
// delivered locally and a bound socket could fail to reach it.

var boundIf atomic.Uint32

// SetBoundInterface sets the interface index the service's sockets are tied to from now on, and re-ties the
// WireGuard sockets already open (they are opened before an exit is chosen and outlive the choice). 0 unties
// them. Elsewhere than Windows and macOS it does nothing: the packet mark does this job.
func SetBoundInterface(index uint32) {
	boundIf.Store(index)
	rebindAll(index)
}

// BoundInterface is the interface index in force, 0 for none.
func BoundInterface() uint32 { return boundIf.Load() }

// bindable is the part of a WireGuard bind that ties its two sockets to an interface (wireguard-go's
// BindSocketToInterface, implemented by the Windows binds).
type bindable interface {
	BindSocketToInterface4(index uint32, blackhole bool) error
	BindSocketToInterface6(index uint32, blackhole bool) error
}

var (
	bindsMu sync.Mutex
	binds   []any
)

// registerBind remembers a bind so that SetBoundInterface can tie and untie its sockets later. It ties them now if an
// interface is already in force.
func registerBind(b any) {
	if runtime.GOOS != "windows" && runtime.GOOS != "darwin" {
		return
	}
	bindsMu.Lock()
	binds = append(binds, b)
	bindsMu.Unlock()
	if idx := BoundInterface(); idx != 0 {
		_ = bindOne(b, idx)
	}
}

func rebindAll(index uint32) {
	bindsMu.Lock()
	defer bindsMu.Unlock()
	live := binds[:0]
	for _, b := range binds {
		if err := bindOne(b, index); err != nil && err == net.ErrClosed {
			continue
		}
		live = append(live, b)
	}
	binds = live
}

// isLocalDestination says whether host is this computer: loopback, or an address of one of its interfaces. The
// unspecified address is not (a socket that listens everywhere is exactly what has to be tied).
func isLocalDestination(host string) bool {
	ip := net.ParseIP(host)
	if ip == nil || ip.IsUnspecified() {
		return false
	}
	if ip.IsLoopback() {
		return true
	}
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return false
	}
	for _, a := range addrs {
		if n, ok := a.(*net.IPNet); ok && n.IP.Equal(ip) {
			return true
		}
	}
	return false
}

// wantFamilies says which socket options a socket needs: IPv4, IPv6, or both for a dual-stack one.
func wantFamilies(network, host string) (v4, v6 bool) {
	ip := net.ParseIP(host)
	switch {
	case strings.HasSuffix(network, "4"):
		return true, false
	case strings.HasSuffix(network, "6"):
		return false, true
	case ip != nil && ip.To4() != nil && !ip.IsUnspecified():
		return true, false
	case ip != nil && ip.To4() == nil:
		return false, true
	}
	return true, true
}

// controlBound is the part of Control that ties the socket to the interface in force.
func controlBound(network, address string, c syscall.RawConn) error {
	idx := BoundInterface()
	if idx == 0 {
		return nil
	}
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		host = address
	}
	if isLocalDestination(host) {
		return nil
	}
	return bindSocket(c, network, host, idx)
}
