package clientcore

import (
	"context"
	"errors"
	"net"
	"strings"
	"testing"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/meshnode"
)

func TestExitRoutesSendEverythingUnmarkedIntoTheTunnelAndNothingElseOfTheMainTable(t *testing.T) {
	r := &recordedRunner{}
	if err := newExitRoutes(r.run).Install(); err != nil {
		t.Fatal(err)
	}
	want := []string{
		tun0("ip -4 route replace default dev nero0 table 17999"),
		"ip -4 rule add not fwmark 0x4e45 table 17999 pref 17001",
		"ip -4 rule add table main suppress_prefixlength 0 pref 17000",
		tun0("ip -6 route replace default dev nero0 table 17999"),
		"ip -6 rule add not fwmark 0x4e45 table 17999 pref 17001",
		"ip -6 rule add table main suppress_prefixlength 0 pref 17000",
	}
	if strings.Join(r.calls, "|") != strings.Join(want, "|") {
		t.Errorf("calls:\n%s", strings.Join(r.calls, "\n"))
	}
}

func TestExitRoutesOnAKernelWithoutIPv6SetTheIPv4HalfOnly(t *testing.T) {
	r := &recordedRunner{}
	x := newExitRoutes(r.run)
	x.hasIPv6 = func() bool { return false }
	if err := x.Install(); err != nil {
		t.Fatal(err)
	}
	if len(r.calls) != 3 {
		t.Errorf("want the three IPv4 steps, got %q", r.calls)
	}
	for _, c := range r.calls {
		if !strings.HasPrefix(c, "ip -4 ") {
			t.Errorf("touched IPv6: %q", c)
		}
	}
}

func TestExitRoutesRemoveOnlyWhatInstallAddedAndAreIdempotent(t *testing.T) {
	r := &recordedRunner{fail: map[string]error{"ip -4 rule del": errors.New("No such file or directory")}}
	x := newExitRoutes(r.run)
	if err := x.Remove(); err != nil {
		t.Fatalf("removing what is not there is not an error: %v", err)
	}
	for _, c := range r.calls {
		if !strings.Contains(c, "pref 1700") && !strings.Contains(c, "table 17999") {
			t.Errorf("touched something that is not ours: %q", c)
		}
	}
	if len(r.calls) == 0 {
		t.Error("nothing was undone")
	}
}

func TestExitRoutesThatFailHalfWayAreTakenBack(t *testing.T) {
	r := &recordedRunner{fail: map[string]error{"ip -6 route replace": errors.New("boom")}}
	err := newExitRoutes(r.run).Install()
	if err == nil || !strings.Contains(err.Error(), "boom") {
		t.Fatalf("got %v", err)
	}
	undone := false
	for _, c := range r.calls {
		undone = undone || strings.HasPrefix(c, "ip -4 rule del")
	}
	if !undone {
		t.Errorf("the IPv4 rules were left in place: %q", r.calls)
	}
}

func TestNameServiceInExitModePointsTheWholeSystemAtTheExitAndListensOnNothing(t *testing.T) {
	r := &recordedRunner{}
	ns := NewNameService(hostWith(r, "resolvectl"))
	ns.listen = func(string) (net.PacketConn, error) {
		t.Error("exit mode must not listen: the exit answers")
		return nil, errors.New("no")
	}
	if err := ns.StartRemote(tun0("nero0")); err != nil {
		t.Fatal(err)
	}
	want := []string{
		tun0("resolvectl dns nero0 100.100.100.100"),
		tun0("resolvectl domain nero0 ~."),
		tun0("resolvectl default-route nero0 yes"),
	}
	if strings.Join(r.calls, "|") != strings.Join(want, "|") {
		t.Errorf("calls %q", r.calls)
	}
	if st := ns.State(); st.Status != NamesOK {
		t.Errorf("%+v", st)
	}
	r.calls = nil
	ns.Stop()
	if len(r.calls) != 1 || r.calls[0] != tun0("resolvectl revert nero0") {
		t.Errorf("stop: %q", r.calls)
	}
}

func fullTunnelNetmap() (*control.NetmapResponse, []control.NetmapPeer) {
	doc, peers := testNetmap()
	peers = append(peers, control.NetmapPeer{NodeID: "pk_aaaaaaaaaaaaaaaa", Name: "milano", AllowedIPs: []string{"100.64.0.2/32", "0.0.0.0/0", "::/0"}})
	doc.Peers = peers
	return doc, peers
}

func exitTunnel(t *testing.T, node *fakeNode, sw *fakeSwitch, rr *recordedRunner) (*MeshTunnel, *meshnode.Options) {
	t.Helper()
	var got meshnode.Options
	tun := tunTunnel(t, rr, func(_ context.Context, o meshnode.Options) (nodeHandle, error) { got = o; return node, nil })
	tun.ks = newKSController(sw, t.TempDir())
	tun.routes = newExitRoutes(rr.run)
	return tun, &got
}

func TestMeshTunnelWithAnExitRoutesEverythingArmsTheKillSwitchAndTakesDNSToTheExit(t *testing.T) {
	node := &fakeNode{}
	node.ready.Store(true)
	sw, rr := &fakeSwitch{}, &recordedRunner{}
	tun, _ := exitTunnel(t, node, sw, rr)
	err := tun.Up(context.Background(), UpRequest{Method: MethodWireGuard, Key: testKey(), ExitNodeID: "pk_aaaaaaaaaaaaaaaa", AllowLAN: false})
	if err != nil {
		t.Fatal(err)
	}
	if !sw.armed {
		t.Error("auto mode did not arm the kill switch for a full-tunnel exit")
	}
	if p := sw.plans[len(sw.plans)-1]; p.AllowLAN {
		t.Error("the local network is open although nobody allowed it")
	}
	joined := strings.Join(rr.calls, "\n")
	for _, want := range []string{tun0("ip -4 route replace default dev nero0 table 17999"), tun0("resolvectl domain nero0 ~."), tun0("resolvectl default-route nero0 yes")} {
		if !strings.Contains(joined, want) {
			t.Errorf("missing %q in\n%s", want, joined)
		}
	}
	if strings.Contains(joined, "ip addr add 100.100.100.100") {
		t.Error("a local resolver was set up although the exit answers")
	}
	if err := tun.Down(context.Background()); err != nil {
		t.Fatal(err)
	}
	if sw.armed {
		t.Error("a deliberate Down left the auto kill switch armed")
	}
	if !strings.Contains(strings.Join(rr.calls, "\n"), "ip -4 rule del pref 17001") {
		t.Errorf("the routes were left in place: %q", rr.calls)
	}
}

func TestMeshTunnelAllowsTheLocalNetworkWhenThePersonDid(t *testing.T) {
	node := &fakeNode{}
	node.ready.Store(true)
	sw, rr := &fakeSwitch{}, &recordedRunner{}
	tun, _ := exitTunnel(t, node, sw, rr)
	if err := tun.Up(context.Background(), UpRequest{Method: MethodWireGuard, Key: testKey(), ExitNodeID: "pk_aaaaaaaaaaaaaaaa", AllowLAN: true}); err != nil {
		t.Fatal(err)
	}
	if p := sw.plans[len(sw.plans)-1]; !p.AllowLAN {
		t.Error("the local network was not opened")
	}
}

func TestMeshTunnelWithoutAnExitInstallsNoRoutesAndStaysOpenInAutoMode(t *testing.T) {
	node := &fakeNode{}
	node.ready.Store(true)
	sw, rr := &fakeSwitch{}, &recordedRunner{}
	tun, _ := exitTunnel(t, node, sw, rr)
	if err := tun.Up(context.Background(), UpRequest{Method: MethodWireGuard, Key: testKey()}); err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(rr.calls, "\n")
	if sw.armed || strings.Contains(joined, "route replace") || strings.Contains(joined, "rule add") {
		t.Errorf("armed=%v calls=%q", sw.armed, rr.calls)
	}
}

func TestMeshTunnelThatCannotInstallTheRoutesDoesNotComeUp(t *testing.T) {
	node := &fakeNode{}
	node.ready.Store(true)
	sw, rr := &fakeSwitch{}, &recordedRunner{fail: map[string]error{"ip -4 route replace": errors.New("no permission")}}
	tun, _ := exitTunnel(t, node, sw, rr)
	if err := tun.Up(context.Background(), UpRequest{Method: MethodWireGuard, Key: testKey(), ExitNodeID: "pk_aaaaaaaaaaaaaaaa"}); err == nil {
		t.Fatal("came up without the routes the exit needs: its traffic would have gone out the open way")
	}
	if node.stopped.Load() != 1 {
		t.Error("the node was left running")
	}
}

func TestMeshTunnelReportsWhetherTheExitIsInTheNetmap(t *testing.T) {
	node := &fakeNode{}
	node.ready.Store(true)
	sw, rr := &fakeSwitch{}, &recordedRunner{}
	tun, got := exitTunnel(t, node, sw, rr)
	if err := tun.Up(context.Background(), UpRequest{Method: MethodWireGuard, Key: testKey(), ExitNodeID: "pk_aaaaaaaaaaaaaaaa"}); err != nil {
		t.Fatal(err)
	}
	if st := tun.ExitStatus(); st != ExitWaiting {
		t.Errorf("before a netmap with the exit: %q", st)
	}
	doc, peers := fullTunnelNetmap()
	got.OnNames(doc, peers)
	if st := tun.ExitStatus(); st != ExitActive {
		t.Errorf("with the exit in the netmap: %q", st)
	}
	d2, p2 := testNetmap()
	got.OnNames(d2, p2)
	if st := tun.ExitStatus(); st != ExitWaiting {
		t.Errorf("the exit left the netmap: %q (the app keeps failing closed, and says so)", st)
	}
}

// The node takes the exit out of its netmap, or all of it: the routes stay, with the kill switch and without.
func TestAnExitThatLeavesTheNetmapKeepsTheRoutes(t *testing.T) {
	for _, mode := range []KillSwitchMode{KillSwitchModeAuto, KillSwitchModeOff} {
		node := &fakeNode{}
		node.ready.Store(true)
		sw, rr := &fakeSwitch{}, &recordedRunner{}
		tun, got := exitTunnel(t, node, sw, rr)
		if err := tun.ks.SetMode(mode); err != nil {
			t.Fatal(err)
		}
		if err := tun.Up(context.Background(), UpRequest{Method: MethodWireGuard, Key: testKey(), ExitNodeID: "pk_aaaaaaaaaaaaaaaa"}); err != nil {
			t.Fatal(err)
		}
		got.OnNames(fullTunnelNetmap())
		armed := sw.armed
		if armed != (mode != KillSwitchModeOff) {
			t.Fatalf("%s: armed %v", mode, armed)
		}
		rr.calls = nil
		got.OnNames(testNetmap())
		got.OnNames(nil, nil)
		for _, c := range rr.calls {
			if strings.Contains(c, "rule del") || strings.Contains(c, "flush") || strings.Contains(c, "revert") {
				t.Errorf("%s: %q opened the direct way", mode, c)
			}
		}
		if sw.armed != armed || node.stopped.Load() != 0 || tun.ExitStatus() != ExitWaiting {
			t.Errorf("%s: armed %v, stopped %d, %q", mode, sw.armed, node.stopped.Load(), tun.ExitStatus())
		}
	}
}

func TestChangingTheExitOfAConnectedTunnelNeverTakesTheRoutesDown(t *testing.T) {
	node := &fakeNode{}
	node.ready.Store(true)
	sw, rr := &fakeSwitch{}, &recordedRunner{}
	tun, _ := exitTunnel(t, node, sw, rr)
	_ = tun.Up(context.Background(), UpRequest{Method: MethodWireGuard, Key: testKey(), ExitNodeID: "pk_aaaaaaaaaaaaaaaa"})
	rr.calls = nil
	if err := tun.SetExit(context.Background(), "pk_bbbbbbbbbbbbbbbb", false); err != nil {
		t.Fatal(err)
	}
	for _, c := range rr.calls {
		if strings.Contains(c, "rule del") || strings.Contains(c, "revert") {
			t.Errorf("switching exits opened a gap: %q", c)
		}
	}
	if !sw.armed {
		t.Error("the kill switch was lifted while switching")
	}
	// Clearing it does take everything back, in one go.
	if err := tun.SetExit(context.Background(), "", false); err != nil {
		t.Fatal(err)
	}
	if sw.armed {
		t.Error("with no exit left the auto kill switch stays armed")
	}
	if !strings.Contains(strings.Join(rr.calls, "\n"), "ip -4 rule del pref 17001") {
		t.Errorf("routes remain: %q", rr.calls)
	}
}

// tun0 is a command or a name as written for the interface "nero0", with the name this platform gives its tunnel
// (the commands are the Linux ones; only the interface differs on macOS).
func tun0(s string) string { return strings.ReplaceAll(s, "nero0", tunInterface) }
