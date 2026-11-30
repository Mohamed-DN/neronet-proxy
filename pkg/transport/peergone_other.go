//go:build !windows

package transport

import (
	"errors"
	"syscall"
)

// isPeerGone reports whether a receive error is only the news that a datagram sent earlier found nobody.
func isPeerGone(err error) bool {
	return errors.Is(err, syscall.ECONNRESET) || errors.Is(err, syscall.ECONNREFUSED)
}
