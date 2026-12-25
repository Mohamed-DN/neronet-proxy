//go:build !linux && !darwin

package meshnode

import "time"

// timeAsleep is zero where the clock that Go measures with goes on during sleep, as on Windows.
func timeAsleep() time.Duration { return 0 }
