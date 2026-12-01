//go:build !android && !linux

package mobile

import (
	"errors"

	"golang.zx2c4.com/wireguard/tun"
)

// deviceFromFD is the Android path only. The package builds elsewhere so that the whole tree builds for every
// platform the other apps ship on, but a node started from a descriptor exists only on Android (and Linux tests).
func deviceFromFD(int) (tun.Device, error) {
	return nil, errors.New("an interface handed over as a descriptor is only supported on Android")
}
