//go:build darwin

package clientcore

import (
	"os/exec"
	"testing"

	"golang.zx2c4.com/wireguard/tun"
)

// newIntegrationTUN makes a utun device named utun233 with a mesh address, as the data plane does.
func newIntegrationTUN(t *testing.T) (tun.Device, func()) {
	t.Helper()
	dev, err := tun.CreateTUN(tunInterface, 1400)
	if err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("/sbin/ifconfig", tunInterface, "inet", "100.64.7.2", "100.64.7.2", "netmask", "255.192.0.0", "alias").CombinedOutput(); err != nil {
		_ = dev.Close()
		t.Fatalf("ifconfig: %v: %s", err, out)
	}
	return dev, func() { _ = dev.Close() }
}
