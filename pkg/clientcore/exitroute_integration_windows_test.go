//go:build windows

package clientcore

import (
	"net/netip"
	"testing"

	"golang.zx2c4.com/wireguard/tun"
	"golang.zx2c4.com/wireguard/windows/tunnel/winipcfg"
)

// newIntegrationTUN makes a Wintun adapter named nero0 with a mesh address, as the data plane does.
func newIntegrationTUN(t *testing.T) (tun.Device, func()) {
	t.Helper()
	dev, err := tun.CreateTUN(tunInterface, 1420)
	if err != nil {
		t.Fatal(err)
	}
	luid := winipcfg.LUID(dev.(*tun.NativeTun).LUID())
	if err := luid.SetIPAddresses([]netip.Prefix{netip.MustParsePrefix("100.64.7.2/10")}); err != nil {
		_ = dev.Close()
		t.Fatal(err)
	}
	return dev, func() { _ = dev.Close() }
}
