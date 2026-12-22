package derpwire

import (
	"net"

	"golang.org/x/sys/unix"
)

// limitUnread bounds what the other end may have sent on a connection before we read it. It is the window TCP announces,
// not a buffer size, so the kernel's limit on buffers does not cut it further.
func limitUnread(c net.Conn, bytes int) { setTCP(c, unix.TCP_WINDOW_CLAMP, bytes) }

// limitUnsent bounds what waits in the kernel before TCP may send it. Packets that wait above the socket instead are
// still WireGuard's to drop, and a new one does not queue behind megabytes of an older transfer.
func limitUnsent(c net.Conn, bytes int) { setTCP(c, unix.TCP_NOTSENT_LOWAT, bytes) }

func setTCP(c net.Conn, option, value int) {
	tcp, ok := c.(*net.TCPConn)
	if !ok {
		return
	}
	raw, err := tcp.SyscallConn()
	if err != nil {
		return
	}
	// Both options only shorten queues: a kernel that refuses one leaves the connection as it was.
	_ = raw.Control(func(fd uintptr) { _ = unix.SetsockoptInt(int(fd), unix.IPPROTO_TCP, option, value) })
}
