package meshnode

import (
	"context"
	"strings"
	"time"
)

// homeWatchInterval is how often the node looks at which relays it is connected to.
const homeWatchInterval = 500 * time.Millisecond

// homesKey names the relays the node is currently connected to, "" when there is none.
func (h *netmapHolder) homesKey() string {
	m := h.get()
	if m == nil || m.mux == nil {
		return ""
	}
	return strings.Join(m.mux.RelayHomes(), ",")
}

// beatsOrHomeChanges merges the heartbeat ticks with a beat whenever the set of relays the node is connected to
// changes. A peer can send to this node through a relay only after the control plane has been told the node's
// home there and the peer has fetched the netmap that names it; waiting for the next tick (15 s) before telling
// the control plane doubled that wait for a node that has just come up. A beat goes out when the node first has
// a relay and whenever the set changes (a node with no relay sends nothing extra).
func beatsOrHomeChanges(ctx context.Context, ticks <-chan time.Time, h *netmapHolder, every time.Duration) <-chan struct{} {
	out := make(chan struct{}, 1)
	send := func() {
		select {
		case out <- struct{}{}:
		default:
		}
	}
	go func() {
		watch := time.NewTicker(every)
		defer watch.Stop()
		last := ""
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticks:
				send()
			case <-watch.C:
				if now := h.homesKey(); now != last {
					last = now
					if now != "" {
						send()
					}
				}
			}
		}
	}()
	return out
}
