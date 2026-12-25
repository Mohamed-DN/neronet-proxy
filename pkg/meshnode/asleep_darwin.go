package meshnode

import "time"

// timeAsleep is how long this computer has slept since it was started. The clock that Go measures with stands still meanwhile.
func timeAsleep() time.Duration {
	const monotonicRaw, uptimeRaw = 4, 8 // clock_gettime(3): the first goes on during sleep, the second does not
	return clockAhead(monotonicRaw, uptimeRaw)
}
