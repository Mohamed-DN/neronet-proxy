//go:build windows

package sockmark

import (
	"errors"
	"syscall"

	"golang.org/x/sys/windows"
)

// IP_UNICAST_IF and IPV6_UNICAST_IF share the number 31.
const unicastIf = 31

func htonl(v uint32) int {
	return int(v>>24 | (v>>8)&0xff00 | (v<<8)&0xff0000 | v<<24)
}

// bindSocket ties a socket to interface index with IP_UNICAST_IF (the index in network byte order for IPv4, host
// byte order for IPv6). A dual-stack socket gets both options.
func bindSocket(c syscall.RawConn, network, host string, index uint32) error {
	v4, v6 := wantFamilies(network, host)
	var first error
	ok := false
	err := c.Control(func(fd uintptr) {
		h := windows.Handle(fd)
		if v4 {
			if e := windows.SetsockoptInt(h, windows.IPPROTO_IP, unicastIf, htonl(index)); e != nil {
				first = e
			} else {
				ok = true
			}
		}
		if v6 {
			if e := windows.SetsockoptInt(h, windows.IPPROTO_IPV6, unicastIf, int(index)); e != nil {
				if first == nil {
					first = e
				}
			} else {
				ok = true
			}
		}
	})
	if err != nil {
		return err
	}
	if !ok {
		if first == nil {
			first = errors.New("sockmark: no address family to tie the socket to")
		}
		return first
	}
	return nil
}

func bindOne(b any, index uint32) error {
	bb, ok := b.(bindable)
	if !ok {
		return nil
	}
	e4 := bb.BindSocketToInterface4(index, false)
	e6 := bb.BindSocketToInterface6(index, false)
	if e4 != nil && e6 != nil {
		return e4
	}
	return nil
}
