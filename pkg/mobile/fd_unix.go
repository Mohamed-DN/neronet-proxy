//go:build android || linux

package mobile

import (
	"syscall"

	"golang.zx2c4.com/wireguard/tun"
)

// deviceFromFD wraps the descriptor of an interface the host made (Android's VpnService). The descriptor is the
// node's from the call on: it is closed here when it cannot be used.
func deviceFromFD(fd int) (tun.Device, error) {
	dev, _, err := tun.CreateUnmonitoredTUNFromFD(fd)
	if err != nil {
		_ = syscall.Close(fd)
		return nil, err
	}
	return dev, nil
}
