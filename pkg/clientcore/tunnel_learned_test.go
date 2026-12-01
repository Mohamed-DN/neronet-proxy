package clientcore

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/transport"
)

// ADR 0044. A node with no address to declare cannot be dialled, so pinning it to UDP and waiting for a handshake that
// can only come if peers learn its address is a wait it cannot win. It starts on every path, the Mux races UDP first
// and the relay a quarter of a second later, and the first handshake says which one works.

func noDeclareTunnel(t *testing.T, f *pathFake) (*MeshTunnel, *[]string) {
	t.Helper()
	f.set(func() { f.noDeclare = true })
	tun, _ := pathTunnel(t, f, func(c *MeshConfig) { c.UDPWait = 5 * time.Second })
	return tun, &f.sets
}

func TestANodeWithNothingToDeclareUsesUDPAtOnceWhenAPeerLearnsItsAddress(t *testing.T) {
	f := newPathFake() // UDP answers: a peer learned the address
	tun, sets := noDeclareTunnel(t, f)
	start := time.Now()
	if err := tun.Up(context.Background(), upReq(MethodWireGuard)); err != nil {
		t.Fatal(err)
	}
	if took := time.Since(start); took > time.Second {
		t.Errorf("took %s: the 5 s UDP wait was spent on a node that cannot be dialled", took)
	}
	f.mu.Lock()
	got := append([]string(nil), *sets...)
	f.mu.Unlock()
	if len(got) < 2 || got[0] != "" || got[len(got)-1] != transport.UDP {
		t.Errorf("the pin went %q, want every path first and UDP once it answered", got)
	}
	if tun.Transport() != "udp" || tun.Unverified() {
		t.Errorf("transport %q unverified %v, want a proven udp", tun.Transport(), tun.Unverified())
	}
	if m, ok := tun.RememberedMethod(); !ok || m != MethodWireGuard {
		t.Errorf("remembered %q %v: UDP worked and should be remembered", m, ok)
	}
	if tun.UDPFailedReason() != "" {
		t.Errorf("a reason for leaving UDP, %q, on UDP", tun.UDPFailedReason())
	}
}

func TestANodeWithNothingToDeclareIsOnTheRelayAtOnceWhenNoPeerLearnsIt(t *testing.T) {
	f := newPathFake()
	f.set(func() { f.udpOK = false })
	tun, _ := noDeclareTunnel(t, f)
	start := time.Now()
	if err := tun.Up(context.Background(), upReq(MethodWireGuard)); err != nil {
		t.Fatalf("UDP not answering must end on the relay, not in an error: %v", err)
	}
	if took := time.Since(start); took > time.Second {
		t.Errorf("took %s to reach the relay", took)
	}
	if tun.Transport() != "wss" || tun.Method() != MethodWireGuardWSS || tun.Unverified() {
		t.Errorf("transport %q method %q unverified %v, want a proven relay", tun.Transport(), tun.Method(), tun.Unverified())
	}
	if tun.UDPFailedReason() != control.UDPFailedNoHandshake {
		t.Errorf("reason %q, want %q: UDP was tried and no peer answered on it", tun.UDPFailedReason(), control.UDPFailedNoHandshake)
	}
	if rep := tun.ClientReport(); rep == nil || rep.Method != control.ClientMethodRelay {
		t.Errorf("the console is told %+v, want the relay", rep)
	}
	if _, ok := tun.RememberedMethod(); ok {
		t.Error("the relay was remembered before UDP failed a second time")
	}
	f.mu.Lock()
	pin := f.pin
	f.mu.Unlock()
	if pin != transport.DERP {
		t.Errorf("the node is pinned to %q, want the relay", pin)
	}
}

func TestAHandshakeWhosePathIsNotKnownYetIsNotTakenForTheRelay(t *testing.T) {
	f := newPathFake() // a handshake over UDP completed, and the sampler has not said over what yet
	f.set(func() { f.blankReads = 6 })
	tun, _ := noDeclareTunnel(t, f)
	if err := tun.Up(context.Background(), upReq(MethodWireGuard)); err != nil {
		t.Fatal(err)
	}
	if tun.Transport() != "udp" || tun.Method() != MethodWireGuard {
		t.Fatalf("transport %q method %q: a handshake whose path was unknown was read as the relay", tun.Transport(), tun.Method())
	}
}

func TestANodeWithNothingToDeclareStartsOnEveryPathAndANodeWithSomethingStartsOnUDP(t *testing.T) {
	for _, c := range []struct {
		name       string
		noEndpoint bool
		nothing    bool
		forced     bool
		want       string
	}{
		{"told to declare none", true, false, false, ""},
		{"no interface address to declare", false, true, false, ""},
		{"an address to declare", false, false, false, transport.UDP},
		{"told to declare none but UDP is forced", true, false, true, transport.UDP},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := newPathFake()
			tun, opts := pathTunnel(t, f, func(cfg *MeshConfig) { cfg.NoEndpoints = c.noEndpoint })
			tun.declarable = func() bool { return !c.nothing }
			f.set(func() { f.noDeclare = c.noEndpoint || c.nothing })
			req := upReq(MethodWireGuard)
			req.Forced = c.forced
			if err := tun.Up(context.Background(), req); err != nil {
				t.Fatal(err)
			}
			if opts.Transport != c.want {
				t.Errorf("the node started pinned to %q, want %q", opts.Transport, c.want)
			}
			if !opts.NoEndpoints && c.noEndpoint {
				t.Error("the node was not told to declare nothing")
			}
		})
	}
}

func TestANodeThatStartedOnEveryPathIsPutBackOnUDPWhenItHasSomethingToDeclare(t *testing.T) {
	f := newPathFake()
	tun, _ := pathTunnel(t, f, nil)
	tun.declarable = func() bool { return false } // the interfaces could not be listed at the start...
	// ...and the node says it can declare after all (an address came up): it is not an open node.
	if err := tun.Up(context.Background(), upReq(MethodWireGuard)); err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	pin := f.pin
	f.mu.Unlock()
	if pin != transport.UDP || tun.Transport() != "udp" {
		t.Errorf("pin %q transport %q, want UDP alone", pin, tun.Transport())
	}
}

func TestForcedUDPKeepsTheWaitEvenWithNothingToDeclare(t *testing.T) {
	f := newPathFake()
	f.set(func() { f.udpOK = false })
	tun, _ := pathTunnel(t, f, nil) // UDPWait 150 ms
	f.set(func() { f.noDeclare = true })
	req := upReq(MethodWireGuard)
	req.Forced = true
	start := time.Now()
	err := tun.Up(context.Background(), req)
	if !errors.Is(err, ErrNoHandshake) {
		t.Fatalf("forced UDP with UDP unanswered: %v, want ErrNoHandshake", err)
	}
	if took := time.Since(start); took < 140*time.Millisecond {
		t.Errorf("a forced UDP order gave up after %s, before its wait", took)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, s := range f.sets {
		if s == "" {
			t.Error("a forced UDP order was opened to the relay")
		}
	}
}

func TestANodeThatCanDeclareStillWaitsOnUDPAlone(t *testing.T) {
	f := newPathFake()
	f.set(func() { f.udpOK = false })
	tun, opts := pathTunnel(t, f, nil)
	start := time.Now()
	err := tun.Up(context.Background(), upReq(MethodWireGuard))
	if !errors.Is(err, ErrNoHandshake) || time.Since(start) < 140*time.Millisecond {
		t.Fatalf("err %v after %s: a node that can be dialled keeps the UDP wait", err, time.Since(start))
	}
	if opts.Transport != transport.UDP {
		t.Errorf("pinned to %q", opts.Transport)
	}
}

func TestNothingToDeclareAndNobodyToAskStaysUnprovenOnUDP(t *testing.T) {
	f := newPathFake()
	f.set(func() { f.peers = 0 })
	tun, _ := noDeclareTunnel(t, f)
	if err := tun.Up(context.Background(), upReq(MethodWireGuard)); err != nil {
		t.Fatal(err)
	}
	if !tun.Unverified() || tun.Transport() != "udp" {
		t.Errorf("transport %q unverified %v", tun.Transport(), tun.Unverified())
	}
	f.mu.Lock()
	pin := f.pin
	f.mu.Unlock()
	if pin != transport.UDP {
		t.Errorf("pin %q: with nobody to ask, the node is left where the method put it", pin)
	}
	if _, ok := tun.RememberedMethod(); ok {
		t.Error("remembered a method nothing proved")
	}
}

func TestANodeOnTheRelayReturnsToUDPWhenAPeerLearnsItsAddress(t *testing.T) {
	f := newPathFake()
	f.set(func() { f.udpOK = false })
	tun, _ := noDeclareTunnel(t, f)
	if err := tun.Up(context.Background(), upReq(MethodWireGuard)); err != nil {
		t.Fatal(err)
	}
	if tun.Transport() != "wss" {
		t.Fatalf("transport %q, want the relay first", tun.Transport())
	}
	f.set(func() { f.udpOK = true }) // a peer learned the address (it took the handshake WireGuard just sent)
	deadline := time.Now().Add(3 * time.Second)
	for tun.Transport() != "udp" && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if tun.Transport() != "udp" {
		t.Fatalf("still on %q after a learned path answered", tun.Transport())
	}
	if m, ok := tun.RememberedMethod(); !ok || m != MethodWireGuard {
		t.Errorf("remembered %q %v", m, ok)
	}
	if tun.UDPFailedReason() != "" {
		t.Errorf("a reason, %q, is left over from the time on the relay", tun.UDPFailedReason())
	}
}

func TestTheCoreTellsTheTunnelWhenTheOrderIsForced(t *testing.T) {
	for _, forced := range []bool{false, true} {
		tun := &fakeTunnel{}
		c, _ := signedInCore(t, tun)
		if err := c.SetOrder(Order{Methods: []Method{MethodWireGuard, MethodWireGuardWSS}, Forced: forced}); err != nil {
			t.Fatal(err)
		}
		if err := c.Connect(context.Background()); err != nil {
			t.Fatal(err)
		}
		tun.mu.Lock()
		got := tun.lastReq
		tun.mu.Unlock()
		if got.Method != MethodWireGuard || got.Forced != forced {
			t.Errorf("forced=%v: the tunnel got %+v", forced, got)
		}
	}
}
