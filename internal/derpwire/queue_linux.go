package derpwire

import (
	"net"
	"os"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"
)

// limitUnread bounds what the other end may have sent on a connection before we read it. Where net.core.rmem_max does not
// allow a buffer of that size it does nothing: a smaller one would make every connection over a longer line slower.
func limitUnread(c net.Conn, bytes int) {
	// The kernel doubles the value for its own overhead, of which a full segment takes about half as much as it carries.
	size := bytes * 2 / 3
	raw, err := os.ReadFile("/proc/sys/net/core/rmem_max")
	if err != nil {
		return
	}
	if most, err := strconv.Atoi(strings.TrimSpace(string(raw))); err != nil || most < size {
		return
	}
	setSocket(c, unix.SOL_SOCKET, unix.SO_RCVBUF, size)
}

// limitUnsent bounds what waits in the kernel before TCP may send it. Packets that wait above the socket instead are
// still WireGuard's to drop, and a new one does not queue behind megabytes of an older transfer.
func limitUnsent(c net.Conn, bytes int) {
	setSocket(c, unix.IPPROTO_TCP, unix.TCP_NOTSENT_LOWAT, bytes)
}

func setSocket(c net.Conn, level, option, value int) {
	tcp, ok := c.(*net.TCPConn)
	if !ok {
		return
	}
	raw, err := tcp.SyscallConn()
	if err != nil {
		return
	}
	// Both options only shorten queues: a kernel that refuses one leaves the connection as it was.
	_ = raw.Control(func(fd uintptr) { _ = unix.SetsockoptInt(int(fd), level, option, value) })
}
