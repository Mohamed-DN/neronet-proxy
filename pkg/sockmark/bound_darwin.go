//go:build darwin

package sockmark

import (
	"errors"
	"net"
	"reflect"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
)

// bindSocket ties a socket to interface index with IP_BOUND_IF / IPV6_BOUND_IF.
func bindSocket(c syscall.RawConn, network, host string, index uint32) error {
	v4, v6 := wantFamilies(network, host)
	var first error
	ok := false
	err := c.Control(func(fd uintptr) {
		if v4 {
			if e := unix.SetsockoptInt(int(fd), unix.IPPROTO_IP, unix.IP_BOUND_IF, int(index)); e != nil {
				first = e
			} else {
				ok = true
			}
		}
		if v6 {
			if e := unix.SetsockoptInt(int(fd), unix.IPPROTO_IPV6, unix.IPV6_BOUND_IF, int(index)); e != nil {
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

// bindOne ties the two UDP sockets of wireguard-go's StdNetBind to index. That type keeps them in unexported fields
// (ipv4, ipv6 *net.UDPConn) and offers no method for this on macOS, so they are read by reflection; the module is
// pinned, and a test fails when a new version renames the fields.
func bindOne(b any, index uint32) error {
	v := reflect.ValueOf(b)
	for v.Kind() == reflect.Ptr || v.Kind() == reflect.Interface {
		if v.IsNil() {
			return nil
		}
		v = v.Elem()
	}
	if v.Kind() != reflect.Struct {
		return nil
	}
	// The wrapper of pkg/transport/udp embeds the bind as a field of its own.
	if f := v.FieldByName("Bind"); f.IsValid() && f.Kind() == reflect.Interface && !f.IsNil() {
		return bindOne(f.Interface(), index)
	}
	var first error
	found := false
	for _, name := range []string{"ipv4", "ipv6"} {
		f := v.FieldByName(name)
		if !f.IsValid() || f.Kind() != reflect.Ptr || f.IsNil() {
			continue
		}
		conn := (*net.UDPConn)(unsafe.Pointer(f.Pointer()))
		sc, err := conn.SyscallConn()
		if err != nil {
			continue
		}
		found = true
		level, opt := unix.IPPROTO_IP, unix.IP_BOUND_IF
		if name == "ipv6" {
			level, opt = unix.IPPROTO_IPV6, unix.IPV6_BOUND_IF
		}
		if err := sc.Control(func(fd uintptr) {
			if e := unix.SetsockoptInt(int(fd), level, opt, int(index)); e != nil && first == nil {
				first = e
			}
		}); err != nil && first == nil {
			first = err
		}
	}
	if !found {
		return net.ErrClosed
	}
	return first
}
