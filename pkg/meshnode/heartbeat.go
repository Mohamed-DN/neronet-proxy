package meshnode

import (
	"cmp"
	"context"
	"fmt"
	"log"
	"strings"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
)

// clientReportDecorator puts the app's own report into a heartbeat; with no report function it adds nothing.
func clientReportDecorator(report func() *control.ClientTransport) func(*control.HeartbeatRequest) {
	if report == nil {
		return nil
	}
	return func(r *control.HeartbeatRequest) { r.ClientTransport = report() }
}

// clientReportKey names what the app reports, without the time it has been so: a change of it is a reason to
// send a heartbeat now. Nil when there is no report function.
func clientReportKey(report func() *control.ClientTransport) func() string {
	if report == nil {
		return nil
	}
	return func() string {
		c := report()
		if c == nil {
			return ""
		}
		return fmt.Sprintf("%s|%s|%s", c.Method, c.UDPFailedReason, c.ExitState)
	}
}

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
// a relay and whenever the set changes (a node with no relay sends nothing extra). The same goes for the outside
// addresses the relays report: a peer behind a router needs them to connect directly.
//
// extra, when set, names one more thing whose change is a reason to beat (what the app reports about itself).
func beatsOrHomeChanges(ctx context.Context, ticks <-chan time.Time, h *netmapHolder, every time.Duration, extra func() string) <-chan struct{} {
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
		last, lastAddresses := "", ""
		lastExtra := ""
		if extra != nil {
			lastExtra = extra()
		}
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticks:
				send()
			case <-watch.C:
				if extra != nil {
					if now := extra(); now != lastExtra {
						lastExtra = now
						send()
					}
				}
				if now := h.addressesKey(); now != lastAddresses {
					lastAddresses = now
					log.Printf("[SOVEREIGN-NODE] Address on the outside, as the relays see it: %s", cmp.Or(strings.TrimSpace(now), "unknown"))
					if now != "" {
						send()
					}
				}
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
