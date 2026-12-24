package dataplane

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/netip"
	"testing"
	"time"
)

// A VLESS device is a virtual device: its internet traffic takes the same exit path as a
// WireGuard device's, through the gateway or through a mesh exit (ADR 0063).
func TestVirtualDeviceLeavesThroughTheGatewayExit(t *testing.T) {
	lan := lanAddr(t)
	echo := newHostEcho(t, lan)
	r := newVirtRig(t, devicePolicy(deviceAddr, nil, nil))
	vd, _ := r.g.dev.VirtualDialer("dev-1")
	if err := r.g.dev.SetEgress(egressFor(deviceAddr, &EgressClient{ID: "dev-1", Via: EgressLocal, AllowLAN: true, Rules: refuseAll()}), netip.AddrPort{}); err != nil {
		t.Fatal(err)
	}
	if err := echoOver(vd.DialContext, echo.addr, 3*time.Second); err == nil {
		t.Fatal("the device reached a destination its internet rules drop")
	}
	if err := r.g.dev.SetEgress(egressFor(deviceAddr, &EgressClient{ID: "dev-1", Via: EgressLocal, AllowLAN: true}), netip.AddrPort{}); err != nil {
		t.Fatal(err)
	}
	if err := echoOver(vd.DialContext, echo.addr, 8*time.Second); err != nil {
		t.Fatalf("virtual device -> internet through the gateway exit: %v", err)
	}
}

// refuseAll is a client's internet rule that drops everything.
func refuseAll() []InternetRule {
	return []InternetRule{{Prefix: netip.MustParsePrefix("0.0.0.0/0"), PortHi: 65535}}
}

// echoOver opens a TCP connection through a stack to a hostEcho (one mode byte, then every
// byte back) and expects its own bytes.
func echoOver(dial func(context.Context, string, string) (net.Conn, error), dst string, total time.Duration) error {
	deadline := time.Now().Add(total)
	var last error
	for time.Now().Before(deadline) {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		c, err := dial(ctx, "tcp", dst)
		cancel()
		if err != nil {
			last = err
			continue
		}
		_ = c.SetDeadline(time.Now().Add(3 * time.Second))
		buf := make([]byte, 4)
		if _, last = c.Write([]byte("_ping")); last == nil {
			_, last = io.ReadFull(c, buf)
		}
		c.Close()
		if last == nil && string(buf) == "ping" {
			return nil
		}
	}
	return fmt.Errorf("no echo from %s within %s: %w", dst, total, last)
}
