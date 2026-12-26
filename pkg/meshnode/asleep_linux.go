package meshnode

import (
	"time"

	"golang.org/x/sys/unix"
)

// timeAsleep is how long this computer has slept since it was started. The clock that Go measures with stands still meanwhile.
func timeAsleep() time.Duration {
	return clockAhead(unix.CLOCK_BOOTTIME, unix.CLOCK_MONOTONIC)
}
