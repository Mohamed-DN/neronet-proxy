package meshnode

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
)

type scriptedChanges struct {
	answers chan func() (uint64, error)
	asked   chan uint64
	calls   atomic.Int64
}

func (s *scriptedChanges) AwaitChange(ctx context.Context, seen uint64) (uint64, error) {
	s.calls.Add(1)
	select {
	case s.asked <- seen:
	case <-ctx.Done():
		return 0, ctx.Err()
	}
	select {
	case f := <-s.answers:
		return f()
	case <-ctx.Done():
		return 0, ctx.Err()
	}
}

func TestAChangeAsksForABeatAndNothingElseDoes(t *testing.T) {
	src := &scriptedChanges{answers: make(chan func() (uint64, error)), asked: make(chan uint64)}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	ms := time.Millisecond
	var held atomic.Uint64
	held.Store(7)
	beat := watchChanges(ctx, src, func() (uint64, bool) { return held.Load(), true },
		changeTiming{gap: 4 * ms, burst: 100, refill: ms, spread: ms, retry: ms, unsupported: ms})
	for _, step := range []struct {
		name    string
		version uint64
		err     error
		asked   uint64
		beats   bool
		applied uint64 // what the node holds after the beat
	}{
		{"hold ended", 7, nil, 7, false, 7},
		{"changed, and the fetch failed", 9, nil, 7, true, 7},
		{"still not fetched", 9, nil, 7, true, 9},
		{"control plane away", 0, errors.New("refused"), 9, false, 9},
		{"older control plane", 0, control.ErrChangesUnsupported, 9, false, 9},
		// A control plane restored from a backup may count from a lower number.
		{"went back", 3, nil, 9, true, 3},
		{"hold ended again", 3, nil, 3, false, 3},
	} {
		if seen := <-src.asked; seen != step.asked {
			t.Fatalf("%s: asked with %d, want %d", step.name, seen, step.asked)
		}
		held.Store(step.applied)
		src.answers <- func() (uint64, error) { return step.version, step.err }
		select {
		case <-beat:
			if !step.beats {
				t.Fatalf("%s: a beat was asked for", step.name)
			}
		case <-time.After(50 * ms):
			if step.beats {
				t.Fatalf("%s: no beat was asked for", step.name)
			}
		}
	}
}

func TestChangesInARowDoNotFloodTheControlPlane(t *testing.T) {
	src := &scriptedChanges{answers: make(chan func() (uint64, error)), asked: make(chan uint64)}
	ctx, cancel := context.WithTimeout(t.Context(), 200*time.Millisecond)
	defer cancel()
	watchChanges(ctx, src, func() (uint64, bool) { return 0, false },
		changeTiming{gap: time.Millisecond, burst: 3, refill: 40 * time.Millisecond, spread: 1, retry: time.Second, unsupported: time.Second})
	for version := uint64(1); ctx.Err() == nil; version++ {
		select {
		case <-src.asked:
			src.answers <- func() (uint64, error) { return version, nil }
		case <-ctx.Done():
		}
	}
	// Three at once, then one every 40 ms.
	if n := src.calls.Load(); n < 5 || n > 10 {
		t.Errorf("asked %d times in 200 ms", n)
	}
}
