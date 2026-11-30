package clientcore

import (
	"context"
	"errors"
	"fmt"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/meshnode"
)

// What the app tells the console about its own connection (heartbeat field client_transport): the method, since
// when, why UDP was left, and whether the exit answers.

func TestClientReportIsNilWhileNoMethodIsInForce(t *testing.T) {
	f := newPathFake()
	tun, _ := pathTunnel(t, f, nil)
	if r := tun.ClientReport(); r != nil {
		t.Fatalf("a tunnel that is down reported %+v", r)
	}
}

func TestClientReportNamesUDPAndHasNoReason(t *testing.T) {
	f := newPathFake()
	tun, opts := pathTunnel(t, f, nil)
	before := time.Now().Add(-time.Second).Unix()
	if err := tun.Up(context.Background(), upReq(MethodWireGuard)); err != nil {
		t.Fatal(err)
	}
	r := tun.ClientReport()
	if r == nil || r.Method != control.ClientMethodUDP || r.UDPFailedReason != "" || r.ExitState != "" {
		t.Fatalf("report on UDP: %+v", r)
	}
	if r.SinceUnix < before || r.SinceUnix > time.Now().Unix() {
		t.Errorf("since %d is not when the method began", r.SinceUnix)
	}
	if opts.ClientReport == nil {
		t.Fatal("the node was not given the report function: the heartbeat would carry nothing")
	}
	if got := opts.ClientReport(); got == nil || got.Method != control.ClientMethodUDP {
		t.Errorf("the node's report function says %+v", got)
	}
}

func TestClientReportNamesTheRelayAndWhyUDPWasLeft(t *testing.T) {
	f := newPathFake()
	tun, _ := pathTunnel(t, f, nil)
	req := upReq(MethodWireGuardWSS)
	req.UDPFailed = control.UDPFailedNoHandshake
	if err := tun.Up(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	r := tun.ClientReport()
	if r == nil || r.Method != control.ClientMethodRelay || r.UDPFailedReason != control.UDPFailedNoHandshake {
		t.Fatalf("report on the relay: %+v", r)
	}
	if tun.UDPFailedReason() != control.UDPFailedNoHandshake {
		t.Errorf("the tunnel's own reason: %q", tun.UDPFailedReason())
	}
	if err := tun.Down(context.Background()); err != nil {
		t.Fatal(err)
	}
	if tun.ClientReport() != nil || tun.UDPFailedReason() != "" {
		t.Error("a reason or a report outlived the tunnel")
	}
}

func TestClientReportSaysWentQuietAndThenForgetsItOnTheWayBackToUDP(t *testing.T) {
	f := newPathFake()
	tun, _ := pathTunnel(t, f, nil)
	if err := tun.Up(context.Background(), upReq(MethodWireGuard)); err != nil {
		t.Fatal(err)
	}
	f.set(func() { f.udpOK = false })
	waitFor(t, "the move to the relay", func() bool {
		return tun.ClientReport() != nil && tun.ClientReport().Method == control.ClientMethodRelay
	})
	if r := tun.ClientReport(); r.UDPFailedReason != control.UDPFailedWentQuiet {
		t.Errorf("reason after a quiet UDP path: %q", r.UDPFailedReason)
	}
	f.set(func() { f.udpOK = true })
	waitFor(t, "the return to UDP", func() bool { return tun.ClientReport().Method == control.ClientMethodUDP })
	if r := tun.ClientReport(); r.UDPFailedReason != "" {
		t.Errorf("the reason stayed after the return to UDP: %q", r.UDPFailedReason)
	}
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	for until := time.Now().Add(5 * time.Second); time.Now().Before(until); time.Sleep(10 * time.Millisecond) {
		if cond() {
			return
		}
	}
	t.Fatalf("timed out waiting for %s", what)
}

func TestTheCoreHandsTheTunnelWhyUDPFailedWhenItTriesTheRelay(t *testing.T) {
	cases := map[string]struct {
		err  error
		want string
	}{
		"no handshake": {fmt.Errorf("%w (udp, 8s)", ErrNoHandshake), control.UDPFailedNoHandshake},
		"not allowed":  {fmt.Errorf("%w (udp)", ErrNotAllowed), control.UDPFailedNotAllowed},
		"other":        {errors.New("boom"), control.UDPFailedError},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			tun := &fakeTunnel{failures: map[Method]error{MethodWireGuard: c.err}}
			core, _ := signedInCore(t, tun)
			if err := core.Connect(context.Background()); err != nil {
				t.Fatal(err)
			}
			if tun.lastReq.Method != MethodWireGuardWSS || tun.lastReq.UDPFailed != c.want {
				t.Errorf("the relay was tried with %+v, want reason %q", tun.lastReq, c.want)
			}
		})
	}
	tun := &fakeTunnel{}
	core, _ := signedInCore(t, tun)
	if err := core.Connect(context.Background()); err != nil {
		t.Fatal(err)
	}
	if tun.lastReq.Method != MethodWireGuard || tun.lastReq.UDPFailed != "" {
		t.Errorf("UDP worked and still carried a reason: %+v", tun.lastReq)
	}
}

// exitPeers is a netmap with an exit that routes everything and has a WireGuard key.
func exitPeers() (*control.NetmapResponse, []control.NetmapPeer) {
	doc, peers := testNetmap()
	peers = append(peers, control.NetmapPeer{NodeID: "pk_aaaaaaaaaaaaaaaa", Name: "milano", PublicKeyHex: "ab12cd34", AllowedIPs: []string{"100.64.0.2/32", "0.0.0.0/0", "::/0"}})
	doc.Peers = peers
	return doc, peers
}

func TestExitIsAnsweringOnlyWithARecentHandshakeAndNotAnsweringOtherwise(t *testing.T) {
	node := &fakeNode{}
	node.ready.Store(true)
	sw, rr := &fakeSwitch{}, &recordedRunner{}
	tun, got := exitTunnel(t, node, sw, rr)
	tun.cfg.ExitStale = 3 * time.Minute
	var changes atomic.Int32
	tun.OnChange(func() { changes.Add(1) })
	if err := tun.Up(context.Background(), UpRequest{Method: MethodWireGuard, Key: testKey(), ExitNodeID: "pk_aaaaaaaaaaaaaaaa"}); err != nil {
		t.Fatal(err)
	}
	doc, peers := exitPeers()
	got.OnNames(doc, peers)
	if st := tun.ExitStatus(); st != ExitActive {
		t.Fatalf("in the netmap and nothing measured: %q", st)
	}
	now := time.Now()
	obs := func(key string, hs time.Time) []meshnode.PathObservation {
		return []meshnode.PathObservation{{PublicKey: "ffff"}, {PublicKey: key, LastHandshake: hs}}
	}

	// A handshake with another peer says nothing about the exit; a moment after it appeared, none yet is no blame.
	tun.refreshExit(obs("AB12CD34", time.Time{}), now)
	if st := tun.ExitStatus(); st != ExitActive {
		t.Errorf("inside the grace, no handshake: %q", st)
	}
	// The key is compared as hex, whatever the case.
	tun.refreshExit(obs("AB12CD34", now.Add(-20*time.Second)), now)
	if st := tun.ExitStatus(); st != ExitAnswering {
		t.Errorf("a handshake 20 s ago: %q", st)
	}
	tun.refreshExit(obs("ab12cd34", now.Add(-4*time.Minute)), now)
	if st := tun.ExitStatus(); st != ExitNotAnswering {
		t.Errorf("a handshake 4 minutes ago: %q", st)
	}
	if changes.Load() < 2 {
		t.Errorf("the interface was told %d times, want one per change", changes.Load())
	}
	n := changes.Load()
	tun.refreshExit(obs("ab12cd34", now.Add(-4*time.Minute)), now.Add(time.Second))
	if changes.Load() != n {
		t.Error("an unchanged answer was announced again")
	}

	// Never handshaken and past the grace: not answering.
	tun.xm.Lock()
	tun.exitLive = ""
	tun.exitSince = now.Add(-time.Minute)
	tun.xm.Unlock()
	tun.refreshExit(obs("ab12cd34", time.Time{}), now)
	if st := tun.ExitStatus(); st != ExitNotAnswering {
		t.Errorf("no handshake for a minute after the exit appeared: %q", st)
	}

	// The exit leaving the netmap is waiting again, and the measurement is forgotten.
	d2, p2 := testNetmap()
	got.OnNames(d2, p2)
	if st := tun.ExitStatus(); st != ExitWaiting {
		t.Errorf("the exit left the netmap: %q", st)
	}
	got.OnNames(doc, peers)
	if st := tun.ExitStatus(); st != ExitActive {
		t.Errorf("the exit came back: %q (a stale measurement must not survive)", st)
	}
}

func TestExitStateIsInTheReportWhenAnExitWasChosen(t *testing.T) {
	f := newPathFake()
	tun, _ := pathTunnel(t, f, nil)
	if err := tun.Up(context.Background(), upReq(MethodWireGuard)); err != nil {
		t.Fatal(err)
	}
	tun.setExitNode("pk_aaaaaaaaaaaaaaaa", false)
	if r := tun.ClientReport(); r.ExitState != ExitWaiting {
		t.Errorf("an exit chosen and not in the netmap: %q", r.ExitState)
	}
	tun.setExitNode("pk_aaaaaaaaaaaaaaaa", true)
	tun.xm.Lock()
	tun.exitLive = ExitNotAnswering
	tun.xm.Unlock()
	if r := tun.ClientReport(); r.ExitState != control.ExitStateNotAnswering {
		t.Errorf("the exit does not answer: %q", r.ExitState)
	}
}
