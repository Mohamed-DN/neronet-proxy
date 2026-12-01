//go:build windows || darwin

package clientcore

import (
	"net"
	"os"
	"runtime"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/sockmark"
	"golang.zx2c4.com/wireguard/tun"
)

// TestExitRoutesCaptureOrdinaryTrafficAndLetTheServiceThrough is the routing half of the exit on a real machine
// (a disposable runner, elevated), against the real network of the runner:
//
//   - with the routes in, an ordinary socket's packet for a public address goes into the tunnel interface (the
//     test reads it from the device) and never reaches the address;
//   - a socket made by the service's dialer (sockmark) still reaches that address, through the real interface;
//   - with the routes removed the ordinary socket reaches it again, and the service's dialer is untied.
//
// It needs a public address that answers on TCP 443 and a runner that can reach it; 1.1.1.1 is used, and the test
// is skipped (not failed) if the address is unreachable before the routes go in.
func TestExitRoutesCaptureOrdinaryTrafficAndLetTheServiceThrough(t *testing.T) {
	if os.Getenv("NERONET_EXIT_INTEGRATION") != "1" {
		t.Skip("set NERONET_EXIT_INTEGRATION=1 on a disposable machine, elevated (Windows: wintun.dll beside the test)")
	}
	const target = "1.1.1.1:443"
	reach := func(d *net.Dialer) error {
		c, err := d.Dial("tcp4", target)
		if err == nil {
			_ = c.Close()
		}
		return err
	}
	ordinary := &net.Dialer{Timeout: 4 * time.Second}
	service := sockmark.Dialer()
	service.Timeout = 8 * time.Second
	if err := reach(ordinary); err != nil {
		t.Skipf("%s is not reachable from this machine before the routes go in: %v", target, err)
	}

	dev, cleanup := newIntegrationTUN(t)
	defer cleanup()
	var captured atomic.Int32
	go func() {
		bufs := [][]byte{make([]byte, 2048)}
		sizes := []int{0}
		for {
			n, err := dev.Read(bufs, sizes, 16)
			if err != nil {
				return
			}
			if n > 0 && sizes[0] >= 20 {
				p := bufs[0][16 : 16+sizes[0]]
				if p[0]>>4 == 4 && p[16] == 1 && p[17] == 1 && p[18] == 1 && p[19] == 1 {
					captured.Add(1)
				}
			}
		}
	}()

	x := newDesktopExitRoutes(runtime.GOOS, tunInterface, runCommand, physicalInterface)
	if err := x.Install(); err != nil {
		t.Fatalf("installing the exit routes: %v", err)
	}
	removed := false
	defer func() {
		if !removed {
			_ = x.Remove()
		}
	}()
	t.Logf("routes in; the service's sockets are tied to interface %d", sockmark.BoundInterface())

	if err := reach(ordinary); err == nil {
		t.Error("an ordinary socket reached the address with the routes in: the routes do not capture it")
	}
	time.Sleep(500 * time.Millisecond)
	if captured.Load() == 0 {
		t.Error("no packet for the address was read from the tunnel device: it did not go into the tunnel")
	} else {
		t.Logf("%d packets for %s were read from the tunnel device", captured.Load(), target)
	}
	if err := reach(service); err != nil {
		t.Errorf("the service's dialer did not reach the address with the routes in: %v", err)
	}

	if err := x.Remove(); err != nil {
		t.Fatal(err)
	}
	removed = true
	if sockmark.BoundInterface() != 0 {
		t.Error("the service's sockets are still tied to an interface after Remove")
	}
	var err error
	for i := 0; i < 10; i++ {
		if err = reach(ordinary); err == nil {
			break
		}
		time.Sleep(500 * time.Millisecond)
	}
	if err != nil {
		t.Errorf("an ordinary socket does not reach the address after the routes were removed: %v", err)
	}
	_ = tun.Device(dev)
}
