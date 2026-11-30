//go:build darwin

package dataplane

import (
	"net"
	"net/netip"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

// TestUtunCarriesTheMeshPrefix brings up a real utun device and shows that its address is set, that the mesh
// prefix (and only it) is routed into it, and that it is gone after Close. It needs root, so it runs only
// where NERONET_MACOS_INTEGRATION is set (the macOS CI job, as root on a disposable runner); anywhere else it
// is skipped and touches nothing.
func TestUtunCarriesTheMeshPrefix(t *testing.T) {
	if os.Getenv("NERONET_MACOS_INTEGRATION") != "1" {
		t.Skip("set NERONET_MACOS_INTEGRATION=1 on a disposable Mac, as root")
	}
	b, err := newTUNBackend(Config{Mode: ModeTUN, MTU: 1420, InterfaceName: DefaultInterfaceName,
		Addresses: []netip.Prefix{netip.MustParsePrefix("100.64.7.2/10")}})
	if err != nil {
		t.Fatal(err)
	}
	closed := false
	defer func() {
		if !closed {
			_ = b.close()
		}
	}()
	if b.InterfaceName() != DefaultInterfaceName {
		t.Fatalf("the kernel named the device %s, not %s", b.InterfaceName(), DefaultInterfaceName)
	}
	ifc, err := net.InterfaceByName(DefaultInterfaceName)
	if err != nil {
		t.Fatalf("the device is not there: %v", err)
	}
	if ifc.MTU != 1420 {
		t.Errorf("MTU %d, want 1420", ifc.MTU)
	}
	addrs, _ := ifc.Addrs()
	found := false
	for _, a := range addrs {
		if strings.HasPrefix(a.String(), "100.64.7.2/") {
			found = true
		}
	}
	if !found {
		t.Fatalf("the device has addresses %v, want 100.64.7.2", addrs)
	}
	if got := routeIface(t, "100.64.99.9"); got != DefaultInterfaceName {
		t.Errorf("a mesh address is routed to %q, want %s", got, DefaultInterfaceName)
	}
	// Nothing outside the mesh prefix goes into the device: the default route is not ours.
	for _, dst := range []string{"192.0.2.77", "8.8.8.8"} {
		if got := routeIface(t, dst); got == DefaultInterfaceName {
			t.Errorf("%s is routed into %s", dst, DefaultInterfaceName)
		}
	}

	// A connection to a mesh address that nobody answers must come out of the device: its first packet is read.
	go func() {
		c, err := net.DialTimeout("tcp4", "100.64.7.9:9", 3*time.Second)
		if err == nil {
			c.Close()
		}
	}()
	seen := make(chan struct{}, 1)
	go func() {
		const off = 16
		bufs := [][]byte{make([]byte, 2048)}
		sizes := []int{0}
		for {
			n, err := b.dev.Read(bufs, sizes, off)
			if err != nil {
				return
			}
			for i := 0; i < n; i++ {
				p := bufs[i][off : off+sizes[i]]
				if len(p) >= 20 && p[0]>>4 == 4 && netip.AddrFrom4([4]byte{p[16], p[17], p[18], p[19]}) == netip.MustParseAddr("100.64.7.9") && p[9] == 6 {
					select {
					case seen <- struct{}{}:
					default:
					}
					return
				}
			}
		}
	}()
	select {
	case <-seen:
	case <-time.After(8 * time.Second):
		t.Fatal("no packet for a mesh address came out of the device: the mesh route is not in place")
	}

	if err := b.close(); err != nil {
		t.Fatal(err)
	}
	closed = true
	time.Sleep(time.Second)
	if _, err := net.InterfaceByName(DefaultInterfaceName); err == nil {
		t.Error("the device is still there after close")
	}
}

// routeIface is the interface the system routes dst through, from route(8).
func routeIface(t *testing.T, dst string) string {
	t.Helper()
	out, err := exec.Command(routeBin, "-n", "get", dst).CombinedOutput()
	if err != nil {
		return ""
	}
	for _, l := range strings.Split(string(out), "\n") {
		if k, v, ok := strings.Cut(strings.TrimSpace(l), ":"); ok && k == "interface" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}
