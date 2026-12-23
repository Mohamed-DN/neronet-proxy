package meshnode

import (
	"context"
	"net"
	"testing"
	"time"
)

func udpSocket(t *testing.T) *net.UDPConn {
	t.Helper()
	c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	return c
}

func TestTheSecondPortReachesTheNodeAndAnswersEachCaller(t *testing.T) {
	node, in := udpSocket(t), udpSocket(t)
	go func() {
		buf := make([]byte, 100)
		for {
			n, from, err := node.ReadFromUDPAddrPort(buf)
			if err != nil {
				return
			}
			if buf[0] == '?' {
				continue
			}
			_, _ = node.WriteToUDPAddrPort(append([]byte("re:"), buf[:n]...), from)
		}
	}()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		forwardUDP(ctx, in, node.LocalAddr().(*net.UDPAddr).AddrPort(), 2, 300*time.Millisecond)
		close(done)
	}()

	ask := func(c *net.UDPConn, text string) string {
		_, _ = c.WriteTo([]byte(text), in.LocalAddr())
		_ = c.SetReadDeadline(time.Now().Add(150 * time.Millisecond))
		buf := make([]byte, 100)
		n, _, err := c.ReadFrom(buf)
		if err != nil {
			return ""
		}
		return string(buf[:n])
	}
	for range 5 {
		_, _ = udpSocket(t).WriteTo([]byte("?"), in.LocalAddr())
	}
	a, b, c := udpSocket(t), udpSocket(t), udpSocket(t)
	for range 3 {
		if x, y := ask(a, "a"), ask(b, "b"); x != "re:a" || y != "re:b" {
			t.Fatalf("answers %q and %q", x, y)
		}
	}
	if got := ask(c, "c"); got != "" {
		t.Errorf("a caller over the limit was answered: %q", got)
	}
	time.Sleep(500 * time.Millisecond)
	if got := ask(c, "c"); got != "re:c" {
		t.Errorf("silent callers keep their places: %q", got)
	}
	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Error("does not stop with the node")
	}
}
