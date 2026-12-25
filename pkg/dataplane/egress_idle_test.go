package dataplane

import (
	"context"
	"io"
	"net"
	"net/netip"
	"testing"
	"time"

	netstack "github.com/sovereign/proxy/v4/third_party/wireguard-netstack"
)

// udpPair is two UDP sockets that talk to each other.
func udpPair(t *testing.T) (near, far net.Conn) {
	t.Helper()
	a, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	b, err := net.DialUDP("udp", nil, a.LocalAddr().(*net.UDPAddr))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = a.Close(); _ = b.Close() })
	return towards{a, b.LocalAddr()}, b
}

// towards is a listening socket that sends to one address.
type towards struct {
	*net.UDPConn
	to net.Addr
}

func (c towards) Write(b []byte) (int, error) { return c.WriteTo(b, c.to) }

// A stream that only comes in, a call or a video, is in use although the client sends nothing.
func TestAUDPFlowOneSideUsesStaysOpen(t *testing.T) {
	client, phone := udpPair(t)
	host, server := udpPair(t)
	ended := make(chan struct{})
	const idle = 400 * time.Millisecond
	go func() { defer close(ended); pipeUDP(client, host, idle) }()

	buf := make([]byte, 16)
	for until := time.Now().Add(4 * idle); time.Now().Before(until); time.Sleep(idle / 8) {
		if _, err := server.Write([]byte("frame")); err != nil {
			t.Fatalf("the flow ended while the server was sending: %v", err)
		}
		_ = phone.SetReadDeadline(time.Now().Add(2 * time.Second))
		if _, err := phone.Read(buf); err != nil {
			t.Fatalf("a datagram did not arrive: %v", err)
		}
	}
	select {
	case <-ended:
	case <-time.After(10 * idle):
		t.Fatal("a flow nobody uses stayed open")
	}
}

// A phone that loses its network says no goodbye. What the exit opened for it must not stay for ever.
func TestAnExitConnectionEndsWhenItsClientIsGone(t *testing.T) {
	old := egressTCPIdle
	egressTCPIdle = 200 * time.Millisecond
	defer func() { egressTCPIdle = old }()

	tun, phone, err := netstack.CreateNetTUN([]netip.Addr{netip.MustParseAddr("100.64.0.9")}, nil, 1280)
	if err != nil {
		t.Fatal(err)
	}
	defer tun.Close()
	e, err := newEgressStack(1280, netip.AddrPort{}, func(raw []byte) bool {
		_, _ = tun.Write([][]byte{append([]byte(nil), raw...)}, 0)
		return true
	})
	if err != nil {
		t.Fatal(err)
	}
	defer e.close()
	host, internet := net.Pipe()
	defer internet.Close()
	e.dial = func(context.Context, string, string) (net.Conn, error) { return host, nil }
	gone := make(chan struct{})
	go func() {
		buf, sizes := [][]byte{make([]byte, 2048)}, []int{0}
		for {
			if _, err := tun.Read(buf, sizes, 0); err != nil {
				return
			}
			select {
			case <-gone:
			default:
				e.inject(buf[0][:sizes[0]])
			}
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, err := phone.DialContext(ctx, "tcp", "198.51.100.80:80")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.Write([]byte("hello")); err != nil {
		t.Fatal(err)
	}
	if _, err := io.ReadFull(internet, make([]byte, 5)); err != nil {
		t.Fatal(err)
	}
	close(gone)
	_ = internet.SetReadDeadline(time.Now().Add(10 * time.Second))
	if _, err := internet.Read(make([]byte, 1)); err != io.EOF {
		t.Fatalf("the connection to the internet is still there although the phone is gone: %v", err)
	}
}
