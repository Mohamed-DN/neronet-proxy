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
	spread      time.Duration // up to this much more, so that the nodes of a mesh do not all beat at once
	retry       time.Duration // after a failure
	unsupported time.Duration // before asking an older control plane again
}

var defaultChangeTiming = changeTiming{
	gap: time.Second, spread: 300 * time.Millisecond, retry: 5 * time.Second, unsupported: 10 * time.Minute,
}

// watchChanges asks for a heartbeat as soon as the control plane has something new, so that a revoked device or a
// changed rule takes effect within a second or two rather than at the next tick. The ticks go on whatever happens
// here: this only makes a beat come earlier.
func watchChanges(ctx context.Context, src changeSource, seen uint64, timing changeTiming) <-chan struct{} {
	out := make(chan struct{}, 1)
	go func() {
		told := false
		for ctx.Err() == nil {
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
				sleepCtx(ctx, timing.retry)
				continue
			case version == seen:
				// The hold ended. The pause keeps a control plane that answers at once from being asked in a tight loop.
				sleepCtx(ctx, timing.gap/4)
				continue
			}
			seen = version
			sleepCtx(ctx, rand.N(timing.spread))
			select {
			case out <- struct{}{}:
			default: // a beat is already asked for, and it will see this change too
			}
			sleepCtx(ctx, timing.gap)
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
