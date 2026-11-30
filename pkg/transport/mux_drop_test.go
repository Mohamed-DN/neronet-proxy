package transport

import (
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

// Packets from many forged sources: one note in the window, the count carried into the next one, and nothing
// kept per source (a table keyed by source address would grow with every forged address).
func TestDroppedPacketNotesAreLimitedForAllSourcesTogether(t *testing.T) {
	var mu sync.Mutex
	var lines []string
	m := NewMux(Config{Logf: func(f string, a ...any) {
		mu.Lock()
		defer mu.Unlock()
		lines = append(lines, fmt.Sprintf(f, a...))
	}}, []string{UDP})

	for i := 0; i < 10000; i++ {
		m.noteDropped(UDP, fmt.Sprintf("198.51.100.%d:%d", i%250, 1024+i))
	}
	if len(lines) != 1 {
		t.Fatalf("%d notes for 10000 drops in one window, want 1: %q", len(lines), lines)
	}
	if !strings.Contains(lines[0], "dropped 1 packet(s)") {
		t.Errorf("first note: %q", lines[0])
	}

	// The window has passed: the next note counts what was dropped silently in between.
	m.dropNotedAt.Store(time.Now().Add(-31 * time.Second).UnixNano())
	m.noteDropped(UDP, "203.0.113.9:4000")
	if len(lines) != 2 {
		t.Fatalf("%d notes after the window, want 2", len(lines))
	}
	if !strings.Contains(lines[1], "dropped 10000 packet(s)") || !strings.Contains(lines[1], "203.0.113.9:4000") {
		t.Errorf("second note: %q", lines[1])
	}
}
