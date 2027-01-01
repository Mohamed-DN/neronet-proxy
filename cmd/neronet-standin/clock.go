package main

import "time"

// moment is one instant by two clocks: steady cannot be turned back, wall goes on while the machine sleeps.
type moment struct{ steady, wall time.Time }

func thisMoment() moment {
	now := time.Now()
	return moment{steady: now, wall: now.Round(0)}
}

// since is the longer of what the two clocks say.
func (m moment) since(earlier moment) time.Duration {
	return max(m.steady.Sub(earlier.steady), m.wall.Sub(earlier.wall))
}

func (m moment) unix() int64 { return m.wall.Unix() }
