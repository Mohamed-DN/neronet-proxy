package clientcore

import (
	"context"
	"errors"
	"time"
)

// Resuming a connection across a restart of the service (ADR 0040, Windows addendum, the installer).
//
// A person who connected expects the tunnel to be there after the computer starts, and after the program
// is upgraded under them. The core remembers that the tunnel was wanted up (one small value in the key
// store) from a successful Connect until the person's own Disconnect or a sign-out, and a service that
// enabled resuming brings the tunnel up again at start. A stop of the service (the system shutting
// down, an upgrade) is not a Disconnect and does not clear it. Off unless EnableResume is called, so a core
// that is not a service (and the Linux app) behaves as before.

const aliasResume = "resume-connection"

// EnableResume turns the resuming on; Resume then does something.
func (c *Core) EnableResume() {
	c.mu.Lock()
	c.resume = true
	c.mu.Unlock()
}

func (c *Core) resumeEnabled() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.resume
}

// markWanted records that the tunnel is wanted up (true) or that the person took it down (false).
func (c *Core) markWanted(on bool) {
	if !c.resumeEnabled() {
		return
	}
	if on {
		_ = c.cfg.Store.StoreKey(aliasResume, []byte{1})
		return
	}
	_ = c.cfg.Store.DeleteKey(aliasResume)
}

func (c *Core) wanted() bool {
	raw, err := c.cfg.Store.LoadKey(aliasResume)
	return err == nil && len(raw) == 1 && raw[0] == 1
}

// Resume brings the tunnel up again if it was wanted up when the service last stopped, and keeps trying
// (a second apart at first, then up to two minutes) while the network or the console is not there yet. It
// returns when the tunnel is up, when the person takes it down or signs out, when the sign-in is gone, or when
// ctx ends. The service runs it in its own goroutine.
func (c *Core) Resume(ctx context.Context) {
	if !c.resumeEnabled() || !c.wanted() {
		return
	}
	sleep := c.cfg.Sleep
	if sleep == nil {
		sleep = sleepCtx
	}
	wait := time.Second
	for {
		if !c.wanted() {
			return
		}
		if p := c.State().Phase; p != PhaseDisconnected && p != PhaseFailed {
			return
		}
		err := c.Connect(ctx)
		if err == nil || errors.Is(err, ErrRevoked) || errors.Is(err, ErrSuspended) {
			return
		}
		if sleep(ctx, wait) != nil {
			return
		}
		if wait *= 2; wait > 2*time.Minute {
			wait = 2 * time.Minute
		}
	}
}
