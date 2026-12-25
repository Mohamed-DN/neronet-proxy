package meshnode

import (
	"fmt"
	"net"

	"golang.org/x/sys/unix"
)

// smallQueues says when the system gives the node's sockets less room than they need, or nothing. A container cannot
// change that: the limit is the host's.
func smallQueues() string {
	c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		return ""
	}
	defer c.Close()
	roomyQueues(c)
	if raw, err := c.SyscallConn(); err == nil {
		// The engine's sockets take what they need by force where they may (conn/controlfns_linux.go).
		_ = raw.Control(func(fd uintptr) {
			_ = unix.SetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_RCVBUFFORCE, queueBytes)
		})
	}
	got := granted(c)
	if got == 0 || got >= queueBytes {
		return ""
	}
	return fmt.Sprintf("The system lets a UDP socket hold %d KiB, %d are needed: fast transfers will lose packets. "+
		"On the host run: sudo sh scripts/ops/udp-queues.sh apply (docs/en/admin-guide.md, \"Room for fast transfers\")",
		got>>10, queueBytes>>10)
}

// granted is what the system granted for reading, 0 when it does not say.
func granted(c *net.UDPConn) int {
	raw, err := c.SyscallConn()
	if err != nil {
		return 0
	}
	n := 0
	_ = raw.Control(func(fd uintptr) {
		n, _ = unix.GetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_RCVBUF)
	})
	return n / 2 // Linux counts its own overhead in and answers twice what it was asked for
}
