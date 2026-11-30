//go:build linux

package sockmark

import (
	"context"
	"errors"
	"net"
	"syscall"
	"testing"
)

func TestNoMarkMeansNoChangeToTheSocket(t *testing.T) {
	Set(0)
	if Get() != 0 {
		t.Fatal("mark not cleared")
	}
	l, err := ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	if got := markOf(t, l); got != 0 {
		t.Errorf("an unmarked process marked a socket: %d", got)
	}
}

func TestSocketsOpenedThroughThePackageCarryTheMark(t *testing.T) {
	Set(0x4e45)
	defer Set(0)
	l, err := ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if errors.Is(err, syscall.EPERM) {
		t.Skip("setting a socket mark needs CAP_NET_ADMIN; this run has none")
	}
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	got := markOf(t, l)
	if got != 0x4e45 {
		t.Errorf("mark %#x", got)
	}

	tl, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer tl.Close()
	go func() {
		c, _ := tl.Accept()
		if c != nil {
			c.Close()
		}
	}()
	c, err := Dialer().DialContext(context.Background(), "tcp4", tl.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if m := markOfConn(t, c.(*net.TCPConn)); m != 0x4e45 {
		t.Errorf("dialed socket mark %#x", m)
	}
}

func markOf(t *testing.T, c *net.UDPConn) int {
	t.Helper()
	rc, err := c.SyscallConn()
	if err != nil {
		t.Fatal(err)
	}
	return readMark(t, rc)
}

func markOfConn(t *testing.T, c *net.TCPConn) int {
	t.Helper()
	rc, err := c.SyscallConn()
	if err != nil {
		t.Fatal(err)
	}
	return readMark(t, rc)
}

func readMark(t *testing.T, rc syscall.RawConn) int {
	t.Helper()
	var v int
	var gerr error
	if err := rc.Control(func(fd uintptr) { v, gerr = getMark(int(fd)) }); err != nil {
		t.Fatal(err)
	}
	if gerr != nil {
		t.Fatal(gerr)
	}
	return v
}
