//go:build android || linux

package mobile

import (
	"golang.org/x/sys/unix"
	"golang.zx2c4.com/wireguard/tun"
)

// deviceFromFD wraps the descriptor of an interface the host made (Android's VpnService). The descriptor is the
// node's from the call on: it is closed when it cannot be used, and only once, because its number may belong to
// another file a moment later.
func deviceFromFD(fd int) (tun.Device, error) {
	// What is wrong with a descriptor shows here, while it is still only a number.
	ifr, err := unix.NewIfreq("")
	if err == nil {
		err = unix.SetNonblock(fd, true)
	}
	if err == nil {
		err = unix.IoctlIfreq(fd, unix.TUNGETIFF, ifr)
	}
	if err != nil {
		_ = unix.Close(fd)
		return nil, err
	}
	// From here a file of the library's owns it and closes it, also after an error.
	dev, _, err := tun.CreateUnmonitoredTUNFromFD(fd)
	return dev, err
}
