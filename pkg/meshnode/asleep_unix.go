//go:build linux || darwin

package meshnode

import (
	"time"

	"golang.org/x/sys/unix"
)

// clockAhead is by how much one clock is ahead of another. Zero if one cannot be read: the age is then what it was before.
func clockAhead(clock, of int32) time.Duration {
	var a, b unix.Timespec
	if unix.ClockGettime(clock, &a) != nil || unix.ClockGettime(of, &b) != nil {
		return 0
	}
	return max(0, time.Duration(a.Nano()-b.Nano()))
}
