//go:build linux

package clientcore

import (
	"context"
	"os"
	"os/exec"
	"time"
)

// hostNetworkID describes the network this machine is on now (see netMemory). The Wi-Fi name comes from
// iwgetid when it is installed; a wired network, or a machine without it, has none.
func hostNetworkID() string {
	route, err := os.ReadFile("/proc/net/route")
	if err != nil {
		return ""
	}
	arp, _ := os.ReadFile("/proc/net/arp")
	ssid := ""
	if p, err := exec.LookPath("iwgetid"); err == nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if out, err := exec.CommandContext(ctx, p, "-r").Output(); err == nil && len(out) <= 64 {
			ssid = string(out)
		}
	}
	return describeNetwork(string(route), string(arp), ssid)
}
