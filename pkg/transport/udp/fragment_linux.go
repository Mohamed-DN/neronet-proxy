package udp

import (
	"errors"
	"net"
	"reflect"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
	"golang.zx2c4.com/wireguard/conn"
)

// allowFragments lets routers cut the tunnel's IPv4 packets, as the kernel's own WireGuard does. By default Linux marks
// them "do not fragment", and a line with a smaller packet size (some mobile, PPPoE and nested-tunnel lines) then loses
// every full packet: without a word where the ICMP answer is filtered, and otherwise by refusing the large batches the
// bind sends. IPv6 is left alone, because its routers never cut packets.
//
// The bind keeps its sockets to itself on Linux, so the IPv4 one is read from its field; false says it was not found.
func allowFragments(b conn.Bind) bool {
	std, ok := b.(*conn.StdNetBind)
	if !ok {
		return false
	}
	field := reflect.ValueOf(std).Elem().FieldByName("ipv4")
	if !field.IsValid() || field.Type() != reflect.TypeFor[*net.UDPConn]() {
		return false
	}
	socket := *(**net.UDPConn)(unsafe.Pointer(field.UnsafeAddr()))
	if socket == nil {
		return false
	}
	raw, err := socket.SyscallConn()
	if err != nil {
		return false
	}
	var failed error
	err = raw.Control(func(fd uintptr) {
		failed = unix.SetsockoptInt(int(fd), unix.IPPROTO_IP, unix.IP_MTU_DISCOVER, unix.IP_PMTUDISC_OMIT)
	})
	return err == nil && failed == nil
}

// tooBigForBatch reports whether the kernel refused a batch because one of its packets does not fit the path.
func tooBigForBatch(err error) bool {
	return errors.Is(err, syscall.EMSGSIZE) || errors.Is(err, syscall.EINVAL)
}
