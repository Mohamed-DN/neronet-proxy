package meshnode

import (
	"testing"
	"time"
)

func TestNetWatchTellsAChangeFromAPause(t *testing.T) {
	key := ""
	w := &netWatch{key: func() string { return key }}
	now := time.Now()
	look := func(k string, later time.Duration) string {
		key, now = k, now.Add(later)
		return w.look(now)
	}
	for i, step := range []struct {
		key   string
		later time.Duration
		want  string
	}{
		{"", 0, ""},
		{"192.0.2.10", 2 * time.Second, ""}, // the first network is not a change
		{"192.0.2.10", 2 * time.Second, ""},
		{"", 2 * time.Second, ""}, // nothing can be done without a network
		{"192.0.2.10", 2 * time.Second, "the network is back"},
		{"192.0.2.10", 2 * time.Second, ""},
		{"198.51.100.7", 2 * time.Second, "the network changed"},
		{"", 2 * time.Second, ""},
		{"", 2 * time.Second, ""},
		{"192.0.2.10", 2 * time.Second, "the network changed"},
		{"192.0.2.10", 11 * time.Second, ""}, // a busy computer looks late
		{"192.0.2.10", 13 * time.Second, "the computer was asleep"},
		{"192.0.2.10", 2 * time.Second, ""},
	} {
		if got := look(step.key, step.later); got != step.want {
			t.Fatalf("step %d: %q, want %q", i, got, step.want)
		}
	}
}
