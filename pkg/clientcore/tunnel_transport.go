package clientcore

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/meshnode"
	"github.com/sovereign/proxy/v4/pkg/transport"
)

// How the app's WireGuard travels: UDP when it can, the relay (TLS on 443, "wss" in the interface) when UDP is
// blocked, and back to UDP when it is not (ADR 0040, part C).
//
// The relay is the node's own derp-v2 transport: WireGuard's encrypted packets inside a TLS connection to a relay
// the console named, and only when the console's policy allows it for this device. The app adds no transport
// and no permission; it chooses, among the paths the policy allows, which one to use, and it says which.

// pathNode is what the tunnel needs of a running node to choose a path and to know whether it works.
// meshnode.Handle is one; a node without it (a fake, an old build) is accepted as it is, with no proof asked.
type pathNode interface {
	SetTransport(name string) error
	TransportAllowed(name string) bool
	Paths() []meshnode.PathObservation
}

// endpointDeclarer is what a node says of itself: whether it has a UDP address to tell the control plane. A node that
// does not implement it is taken to have one.
type endpointDeclarer interface{ DeclaresEndpoints() bool }

// Defaults of the choice of path; MeshConfig can change each.
const (
	defaultUDPWait      = 8 * time.Second  // no handshake over UDP in this time: UDP counts as blocked
	defaultRetryInitial = 15 * time.Second // first return-to-UDP try after moving to the relay
	defaultRetryMax     = 5 * time.Minute  // the tries double up to this
	defaultRetryWindow  = 30 * time.Second // how long one try, or one move to the relay, is given
	defaultUDPStale     = 3 * time.Minute  // on UDP, no handshake for this long: try the relay
)

func (c MeshConfig) udpWait() time.Duration { return orDuration(c.UDPWait, defaultUDPWait) }
func (c MeshConfig) retryInitial() time.Duration {
	return orDuration(c.RetryInitial, defaultRetryInitial)
}
func (c MeshConfig) retryMax() time.Duration    { return orDuration(c.RetryMax, defaultRetryMax) }
func (c MeshConfig) retryWindow() time.Duration { return orDuration(c.RetryWindow, defaultRetryWindow) }
func (c MeshConfig) udpStale() time.Duration    { return orDuration(c.UDPStale, defaultUDPStale) }
func orDuration(d, def time.Duration) time.Duration {
	if d == 0 {
		return def
	}
	return d
}

// pinFor is the transport a method pins the node to.
func pinFor(m Method) (string, bool) {
	switch m {
	case MethodWireGuard:
		return transport.UDP, true
	case MethodWireGuardWSS:
		return transport.DERP, true
	}
	return "", false
}

// TransportName is what the interface and the status show for a method: udp or wss.
func TransportName(m Method) string {
	switch m {
	case MethodWireGuard:
		return "udp"
	case MethodWireGuardWSS:
		return "wss"
	}
	return ""
}

// handshaken says whether any peer completed a handshake at or after t (the device keeps seconds).
func handshaken(obs []meshnode.PathObservation, t time.Time) bool {
	for _, o := range obs {
		if !o.LastHandshake.IsZero() && o.LastHandshake.Unix() >= t.Unix() {
			return true
		}
	}
	return false
}

// prove waits for a peer to complete a handshake over the path the node is pinned to. UDP is given udpWait; the
// relay is given what is left of ctx. It returns proven=false and no error when there is no peer to ask (nothing
// can be proved, and nothing says the path is bad); ErrNoHandshake when peers exist and none answered;
// ErrNotAllowed when the policy does not offer the path.
func (t *MeshTunnel) prove(ctx context.Context, pn pathNode, m Method) (bool, error) {
	pin, ok := pinFor(m)
	if !ok {
		return false, fmt.Errorf("connection method %q is not available on this device", m)
	}
	if !pn.TransportAllowed(pin) {
		return false, fmt.Errorf("%w (%s)", ErrNotAllowed, TransportName(m))
	}
	started := time.Now()
	wait := ctx
	if m == MethodWireGuard {
		var cancel context.CancelFunc
		wait, cancel = context.WithTimeout(ctx, t.cfg.udpWait())
		defer cancel()
	}
	tick := time.NewTicker(t.poll)
	defer tick.Stop()
	for {
		obs := pn.Paths()
		if len(obs) == 0 {
			return false, nil
		}
		if handshaken(obs, started) {
			return true, nil
		}
		select {
		case <-wait.Done():
			if err := ctx.Err(); err != nil && !errors.Is(err, context.DeadlineExceeded) {
				return false, err
			}
			return false, fmt.Errorf("%w (%s, %s)", ErrNoHandshake, TransportName(m), time.Since(started).Round(100*time.Millisecond))
		case <-tick.C:
		}
	}
}

// proveOpen is the UDP attempt of a node with no address to declare (ADR 0044). Nobody can dial such a node, so UDP can
// only work if the node speaks first and a peer learns its address from the handshake, and the relay is the way in that
// does not depend on that. The node therefore starts on every path the policy allows: the Mux sends a handshake
// initiation over UDP at once and over the relay a quarter of a second later unless UDP has answered, and the first
// handshake that completes says which path works. It returns the method that is true of it: WireGuard when a direct path
// answered, WireGuard over the relay (with the reason UDP was left) when only the relay did, and then pins the node to
// that path as a node that tried UDP and the relay in turn would be.
//
// With nobody to ask it proves nothing and puts the node back on the pin the method asked for. When no peer answers on
// any path in udpWait it returns ErrNoHandshake, as the pinned attempt does.
//
// since is when this Up began: the node is new, so a handshake after it is this node's, even one that completed on UDP
// before the node was ready and this function was reached.
func (t *MeshTunnel) proveOpen(ctx context.Context, pn pathNode, since time.Time) (Method, bool, error) {
	_ = pn.SetTransport("")
	started := since
	wait, cancel := context.WithTimeout(ctx, t.cfg.udpWait())
	defer cancel()
	tick := time.NewTicker(t.poll)
	defer tick.Stop()
	for {
		obs := pn.Paths()
		if len(obs) == 0 {
			_ = pn.SetTransport(transport.UDP)
			return MethodWireGuard, false, nil
		}
		if handshaken(obs, started) {
			// Which path carried it is read from the observation of each peer that handshook; one whose path is not
			// known yet (the sampler has not confirmed it) is waited for, never taken for the relay.
			viaUDP, viaRelay := false, false
			for _, o := range obs {
				if o.LastHandshake.IsZero() || o.LastHandshake.Unix() < started.Unix() {
					continue
				}
				switch o.Transport {
				case transport.UDP:
					viaUDP = true
				case transport.DERP:
					viaRelay = true
				}
			}
			if viaUDP {
				_ = pn.SetTransport(transport.UDP)
				return MethodWireGuard, true, nil
			}
			if viaRelay {
				_ = pn.SetTransport(transport.DERP)
				return MethodWireGuardWSS, true, nil
			}
		}
		select {
		case <-wait.Done():
			if err := ctx.Err(); err != nil && !errors.Is(err, context.DeadlineExceeded) {
				return "", false, err
			}
			return "", false, fmt.Errorf("%w (%s, %s)", ErrNoHandshake, TransportName(MethodWireGuard), time.Since(started).Round(100*time.Millisecond))
		case <-tick.C:
		}
	}
}

// Method is the method in force, "" while the tunnel is down. Transport is the same as the interface names it
// (udp or wss), and Unverified says that no peer has completed a handshake yet over the path in use.
func (t *MeshTunnel) Method() Method {
	t.sm.Lock()
	defer t.sm.Unlock()
	return t.method
}

func (t *MeshTunnel) Transport() string { return TransportName(t.Method()) }

func (t *MeshTunnel) Unverified() bool {
	t.sm.Lock()
	defer t.sm.Unlock()
	return t.method != "" && t.unverified
}

// RememberedMethod is the method that last worked on the network the machine is on now.
func (t *MeshTunnel) RememberedMethod() (Method, bool) { return t.mem.Recall() }

func (t *MeshTunnel) setMethod(m Method, unverified bool) {
	t.sm.Lock()
	changed := t.method != m || t.unverified != unverified
	if t.method != m {
		t.since = time.Now()
	}
	if m != MethodWireGuardWSS {
		t.udpReason = ""
	}
	t.method, t.unverified = m, unverified
	t.sm.Unlock()
	if changed {
		t.xm.Lock()
		f := t.onChanged
		t.xm.Unlock()
		if f != nil {
			f()
		}
	}
}

func (t *MeshTunnel) remember(m Method) {
	if t.mem != nil {
		_ = t.mem.Remember(m)
	}
}

func (t *MeshTunnel) stopSupervisor() {
	t.sm.Lock()
	cancel := t.cancelSup
	t.cancelSup = nil
	t.sm.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (t *MeshTunnel) startSupervisor(pn pathNode, m Method, unproven bool) {
	ctx, cancel := context.WithCancel(context.Background())
	t.sm.Lock()
	t.cancelSup = cancel
	t.sm.Unlock()
	go t.supervise(ctx, pn, m, unproven)
}

// waitFor polls cond until it is true (returning true), the time is up or ctx ends.
func (t *MeshTunnel) waitFor(ctx context.Context, d time.Duration, cond func() bool) bool {
	deadline := time.NewTimer(d)
	defer deadline.Stop()
	tick := time.NewTicker(t.poll)
	defer tick.Stop()
	for {
		if cond() {
			return true
		}
		select {
		case <-ctx.Done():
			return false
		case <-deadline.C:
			return cond()
		case <-tick.C:
		}
	}
}

// supervise keeps the path honest while the tunnel is up. On the relay it tries UDP again now and then, with
// backoff, by allowing every path for a short window and watching whether a peer is reached over UDP; if one
// is, the tunnel returns to UDP. On UDP it watches for the path going quiet and, when no peer has handshaken for
// a long time, tries the relay. Both moves are changes of which paths the node uses, made on the running node:
// the interface, the routes and the kill switch are not touched, so nothing can leave the open way because the
// path changed.
func (t *MeshTunnel) supervise(ctx context.Context, pn pathNode, cur Method, unproven bool) {
	connected := time.Now()
	backoff := t.cfg.retryInitial()
	next := time.Now().Add(backoff)
	lastGood := time.Now()
	var lastExit time.Time
	tick := time.NewTicker(t.poll)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		now := time.Now()
		if now.Sub(lastExit) >= time.Second {
			lastExit = now
			t.refreshExit(pn.Paths(), now)
		}
		if unproven && handshaken(pn.Paths(), connected) {
			// A peer answered at last (a device that has just joined is unknown to its peers for a heartbeat).
			unproven = false
			t.setMethod(cur, false)
			if cur == MethodWireGuard {
				t.remember(cur)
			}
		}
		switch cur {
		case MethodWireGuardWSS:
			if now.Before(next) {
				continue
			}
			since := time.Now()
			_ = pn.SetTransport("")
			back := t.waitFor(ctx, t.cfg.retryWindow(), func() bool {
				for _, o := range pn.Paths() {
					if o.Transport == transport.UDP && !o.ObservedAt.IsZero() && !o.ObservedAt.Before(since) {
						return true
					}
				}
				return false
			})
			if ctx.Err() != nil {
				return
			}
			if back {
				_ = pn.SetTransport(transport.UDP)
				cur = MethodWireGuard
				backoff = t.cfg.retryInitial()
				lastGood = time.Now()
				t.setMethod(cur, false)
				t.remember(cur)
				continue
			}
			_ = pn.SetTransport(transport.DERP)
			// UDP failed twice, a long way apart, while peers answered over the relay: it is blocked here.
			t.remember(cur)
			backoff = min(backoff*2, t.cfg.retryMax())
			next = time.Now().Add(backoff)
		default:
			stale := t.cfg.udpStale()
			if stale < 0 {
				continue
			}
			obs := pn.Paths()
			if len(obs) == 0 {
				lastGood = now
				continue
			}
			for _, o := range obs {
				if o.LastHandshake.After(lastGood) {
					lastGood = o.LastHandshake
				}
			}
			if now.Sub(lastGood) < stale {
				continue
			}
			if !pn.TransportAllowed(transport.DERP) {
				lastGood = now
				continue
			}
			since := time.Now()
			_ = pn.SetTransport(transport.DERP)
			moved := t.waitFor(ctx, t.cfg.retryWindow(), func() bool { return handshaken(pn.Paths(), since) })
			if ctx.Err() != nil {
				return
			}
			if moved {
				t.sm.Lock()
				t.udpReason = control.UDPFailedWentQuiet
				t.sm.Unlock()
				cur = MethodWireGuardWSS
				backoff = t.cfg.retryInitial()
				next = time.Now().Add(backoff)
				t.setMethod(cur, false)
				continue
			}
			_ = pn.SetTransport(transport.UDP)
			lastGood = time.Now()
		}
	}
}
