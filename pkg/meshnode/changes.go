package meshnode

import (
	"context"
	"errors"
	"log"
	"math/rand/v2"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
)

// changeSource is the part of the control client watchChanges needs.
type changeSource interface {
	AwaitChange(ctx context.Context, seen uint64) (uint64, error)
}

// changeTiming spaces out what watchChanges does. A test shortens it.
type changeTiming struct {
	gap         time.Duration // at least this between two beats it asks for
	burst       int           // so many beats may come that close together; after them, one every refill
	refill      time.Duration // keeps a stream of changes well inside the control plane's limit for one node
	spread      time.Duration // up to this much before a beat, so that the nodes of a mesh do not all beat at once
	retry       time.Duration // after a failure, half to one and a half times this
	unsupported time.Duration // before asking an older control plane again
}

var defaultChangeTiming = changeTiming{
	gap: time.Second, burst: 8, refill: 5 * time.Second, spread: 300 * time.Millisecond, retry: 5 * time.Second,
	unsupported: 10 * time.Minute,
}

// watchChanges asks for a heartbeat as soon as the control plane has something new, so that a revoked device or a
// changed rule takes effect within a second or two rather than at the next tick. The ticks go on whatever happens
// here: this only makes a beat come earlier.
//
// held is the version the node has applied. The question is always asked with that, not with the last answer, so a
// beat or a fetch that failed is asked for again after the gap. A node that applies no document (held says false) goes
// by the last answer.
func watchChanges(ctx context.Context, src changeSource, held func() (uint64, bool), timing changeTiming) <-chan struct{} {
	out := make(chan struct{}, 1)
	go func() {
		told := false
		var answered uint64
		left, counted := timing.burst, time.Now()
		for ctx.Err() == nil {
			seen, applies := held()
			if !applies {
				seen = answered
			}
			version, err := src.AwaitChange(ctx, seen)
			switch {
			case ctx.Err() != nil:
				return
			case errors.Is(err, control.ErrChangesUnsupported):
				if !told {
					told = true
					log.Printf("[SOVEREIGN-NODE] The control plane does not announce changes: they arrive with the heartbeat")
				}
				sleepCtx(ctx, timing.unsupported)
				continue
			case err != nil:
				// Every node loses its wait at the same moment when the control plane restarts.
				sleepCtx(ctx, timing.retry/2+rand.N(timing.retry))
				continue
			case version == seen:
				// The hold ended. The pause keeps a control plane that answers at once from being asked in a tight loop.
				sleepCtx(ctx, timing.gap/4)
				continue
			}
			answered = version
			sleepCtx(ctx, rand.N(timing.spread))
			select {
			case out <- struct{}{}:
			default: // a beat is already asked for, and it will see this change too
			}
			if back := int(time.Since(counted) / timing.refill); back > 0 {
				left, counted = min(left+back, timing.burst), counted.Add(time.Duration(back)*timing.refill)
			}
			if left--; left > 0 {
				sleepCtx(ctx, timing.gap)
			} else {
				left = 0
				sleepCtx(ctx, timing.refill)
			}
		}
	}()
	return out
}

// either passes on what arrives on a or b, dropping it when the last one has not been taken yet.
func either(ctx context.Context, a, b <-chan struct{}) <-chan struct{} {
	out := make(chan struct{}, 1)
	go func() {
		for {
			select {
			case <-a:
			case <-b:
			case <-ctx.Done():
				return
			}
			select {
			case out <- struct{}{}:
			default:
			}
		}
	}()
	return out
}
