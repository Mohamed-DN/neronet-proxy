//go:build !linux

package door

import (
	"errors"
	"net"
)

func uidOf(net.Conn) (int, error) {
	return -1, errors.New("this system does not say who is at the other end")
}
