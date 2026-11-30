//go:build windows

package dataplane

import (
	"net"
	"net/netip"
	"os"
	"testing"
	"time"

	"golang.org/x/sys/windows"
	"golang.zx2c4.com/wireguard/tun"
	"golang.zx2c4.com/wireguard/windows/tunnel/winipcfg"
)

// TestWintunAdapterCarriesTheMeshPrefix brings up a real Wintun adapter and shows that its address is set,
// that the mesh prefix (and only it) is routed into it, and that it is gone after Close. It needs an
// elevated process and wintun.dll next to the test binary, so it runs only where NERONET_WINDOWS_INTEGRATION
// is set (the Windows CI job); on a developer's computer it is skipped and touches nothing.
func TestWintunAdapterCarriesTheMeshPrefix(t *testing.T) {
	if os.Getenv("NERONET_WINDOWS_INTEGRATION") != "1" {
		t.Skip("set NERONET_WINDOWS_INTEGRATION=1 on a disposable Windows machine, elevated, with wintun.dll beside the test")
	}
	const name = "nerotest0"
	b, err := newTUNBackend(Config{Mode: ModeTUN, InterfaceName: name, MTU: 1420,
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

	ifc, err := net.InterfaceByName(name)
	if err != nil {
		t.Fatalf("the adapter is not there: %v", err)
	}
	addrs, _ := ifc.Addrs()
	found := false
	for _, a := range addrs {
		if a.String() == "100.64.7.2/10" {
			found = true
		}
	}
	if !found {
		t.Fatalf("the adapter has addresses %v, want 100.64.7.2/10", addrs)
	}
	// The IPv4 interface's own MTU (net.Interface reports the larger of the IPv4 and IPv6 ones, and the
	// adapter has no IPv6 address).
	ipif, err := winipcfg.LUID(b.dev.(*tun.NativeTun).LUID()).IPInterface(windows.AF_INET)
	if err != nil {
		t.Fatal(err)
	}
	if ipif.NLMTU != 1420 {
		t.Errorf("IPv4 MTU %d, want 1420", ipif.NLMTU)
	}

	// A connection to a mesh address that nobody answers must leave through the adapter: its first packet
	// is read from the device.
	go func() {
		c, err := net.DialTimeout("tcp4", "100.64.7.9:9", 3*time.Second)
		if err == nil {
			c.Close()
		}
	}()
	seen := make(chan string, 1)
	go func() {
		bufs := [][]byte{make([]byte, 2048)}
		sizes := []int{0}
		for {
			n, err := b.dev.Read(bufs, sizes, 0)
			if err != nil {
				return
			}
			for i := 0; i < n; i++ {
				p := bufs[i][:sizes[i]]
				if len(p) >= 20 && p[0]>>4 == 4 {
					dst := netip.AddrFrom4([4]byte{p[16], p[17], p[18], p[19]})
					if dst == netip.MustParseAddr("100.64.7.9") && p[9] == 6 {
						select {
						case seen <- dst.String():
						default:
						}
						return
					}
				}
			}
		}
	}()
	select {
	case <-seen:
	case <-time.After(8 * time.Second):
		t.Fatal("no packet for a mesh address came out of the adapter: the mesh route is not in place")
	}

	// Something outside the mesh prefix must not be routed into it.
	rt, err := routeInterface(netip.MustParseAddr("192.0.2.77"))
	if err == nil && rt == name {
		t.Errorf("an address outside the mesh prefix is routed into %s", name)
	}

	if err := b.close(); err != nil {
		t.Fatal(err)
	}
	closed = true
	time.Sleep(time.Second)
	if _, err := net.InterfaceByName(name); err == nil {
		t.Error("the adapter is still there after close")
	}
}

// routeInterface is the name of the interface the system would use to reach dst, from the source address
// it would pick.
func routeInterface(dst netip.Addr) (string, error) {
	c, err := net.Dial("udp4", netip.AddrPortFrom(dst, 9).String())
	if err != nil {
		return "", err
	}
	defer c.Close()
	local := c.LocalAddr().(*net.UDPAddr).IP
	ifs, _ := net.Interfaces()
	for _, i := range ifs {
		as, _ := i.Addrs()
		for _, a := range as {
			if ip, _, err := net.ParseCIDR(a.String()); err == nil && ip.Equal(local) {
				return i.Name, nil
			}
		}
	}
	return "", nil
}
