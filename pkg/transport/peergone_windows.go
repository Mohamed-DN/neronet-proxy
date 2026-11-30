//go:build windows

package transport

import (
	"errors"
	"syscall"
)

// wsaConnReset is WSAECONNRESET (10054), what a read on a UDP socket reports after an earlier send from it
// drew an ICMP "port unreachable" (SIO_UDP_CONNRESET).
const wsaConnReset = syscall.Errno(10054)

// isPeerGone reports whether a receive error is only the news that a datagram sent earlier found nobody.
func isPeerGone(err error) bool { return errors.Is(err, wsaConnReset) }
