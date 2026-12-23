package transport

import "time"

// Climbing back to a better path.
//
// WireGuard sends to wherever its last authenticated packet came from. Under steady traffic that makes the relay a trap:
// a single packet sent over UDP moves the peer there, and the packets still in flight over the relay, arriving after it,
// move it straight back. So a tunnel that once used the relay stayed there for as long as it was busy, although UDP worked.
//
// Two rules let it out, and neither trusts anything WireGuard did not authenticate:
//
//   - while the peer is on a worse path, a small burst goes over every better one as well, better first. Where that path
//     works its copies arrive first and authenticate, and the relayed ones are dropped as replays. Bursts are spaced
//     further apart while they fail;
//   - a better path that carried an authenticated packet a moment ago gets a copy of what is sent on the worse one, so
//     stragglers cannot undo the move.
//
// The packet always goes over the peer's current path too, so a better path that works in one direction only, or stops
// working, costs some duplicates and loses nothing.
const (
	freshPath = 2 * time.Second // how long an authenticated packet vouches for the path it came over

	climbEvery    = 10 * time.Second
	climbEveryMax = 80 * time.Second
	climbPackets  = 128
	climbFor      = time.Second
)

// climb is one peer's state; peerState.mu guards it.
type climb struct {
	best     candidate // the best path an authenticated packet came over lately
	bestSeen time.Time

	started time.Time // the current or last burst
	every   time.Duration
	left    int // packets the current burst may still send
}

// heard records the endpoint WireGuard sends to. An endpoint with an arrival time was made for a received packet, and
// WireGuard only adopts one after authenticating that packet.
func (c *climb) heard(ep *endpoint) {
	if ep.arrived.IsZero() {
		return
	}
	if c.best.ep != nil && Rank(ep.tr) > Rank(c.best.tr) && ep.arrived.Sub(c.bestSeen) <= freshPath {
		return
	}
	if ep.arrived.Before(c.bestSeen) {
		return
	}
	c.best = candidate{tr: ep.tr, ep: ep.inner}
	c.bestSeen = ep.arrived
}

// betterPaths returns the paths that get a copy of bufs besides ep, which the peer is on.
func (m *Mux) betterPaths(ps *peerState, ep *endpoint, bufs [][]byte, now time.Time) []candidate {
	if ep.tr == UDP {
		return nil
	}
	ps.mu.Lock()
	c := &ps.climb
	if c.best.ep != nil && Rank(c.best.tr) < Rank(ep.tr) && now.Sub(c.bestSeen) <= freshPath {
		c.every, c.left = 0, 0
		best := c.best
		ps.mu.Unlock()
		return []candidate{best}
	}
	if c.started.IsZero() || now.Sub(c.started) >= max(c.every, climbEvery) {
		if !c.started.IsZero() {
			c.every = min(max(2*c.every, climbEvery), climbEveryMax)
		}
		c.started, c.left = now, climbPackets
	}
	if c.left <= 0 || now.Sub(c.started) > climbFor {
		ps.mu.Unlock()
		return nil
	}
	c.left -= len(bufs)
	ps.mu.Unlock()

	var out []candidate
	for _, p := range m.candidates(ps, nil) {
		if Rank(p.tr) < Rank(ep.tr) {
			out = append(out, p)
		}
	}
	return out
}
