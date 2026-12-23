package desk

import (
	"context"
	"fmt"
	"net"
	"net/netip"
	"syscall"

	"golang.org/x/sys/unix"
)

// listen opens the port on the overlay address, for packets that came through the overlay interface only. The node
// vouches for a source address on that interface; on any other one it could be made up.
func listen(ctx context.Context, name string, port uint16) (net.Listener, int, error) {
	ifi, addr, err := overlay(name)
	if err != nil {
		return nil, 0, err
	}
	lc := net.ListenConfig{Control: func(_, _ string, c syscall.RawConn) error {
		var bindErr error
		if err := c.Control(func(fd uintptr) { bindErr = unix.BindToDevice(int(fd), name) }); err != nil {
			return err
		}
		return bindErr
	}}
	ln, err := lc.Listen(ctx, "tcp4", netip.AddrPortFrom(addr, port).String())
	return ln, ifi, err
}

// overlay is the interface's number and its IPv4 address.
func overlay(name string) (int, netip.Addr, error) {
	ifi, err := net.InterfaceByName(name)
	if err != nil {
		return 0, netip.Addr{}, err
	}
	addrs, err := ifi.Addrs()
	if err != nil {
		return 0, netip.Addr{}, err
	}
	for _, a := range addrs {
		if p, err := netip.ParsePrefix(a.String()); err == nil && p.Addr().Is4() {
			return ifi.Index, p.Addr(), nil
		}
	}
	return 0, netip.Addr{}, fmt.Errorf("%s has no address yet", name)
}
