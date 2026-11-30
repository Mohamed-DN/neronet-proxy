package clientcore

import (
	"context"
	"errors"
	"net"
	"testing"

	"github.com/sovereign/proxy/v4/pkg/killswitch"
	"github.com/sovereign/proxy/v4/pkg/meshnode"
	"github.com/sovereign/proxy/v4/pkg/sockmark"
)

type fakeSwitch struct {
	armed   bool
	plans   []killswitch.Plan
	armErr  error
	disarms int
}

func (f *fakeSwitch) Arm(p killswitch.Plan) error {
	if f.armErr != nil {
		return f.armErr
	}
	f.armed = true
	f.plans = append(f.plans, p)
	return nil
}
func (f *fakeSwitch) Disarm(string) error { f.armed = false; f.disarms++; return nil }
func (f *fakeSwitch) Armed(string) bool   { return f.armed }

func TestKillSwitchIsArmedWhenTheModeAndTheTunnelSaySo(t *testing.T) {
	for _, c := range []struct {
		mode        KillSwitchMode
		connected   bool
		fullTunnel  bool
		wantArmed   bool
		description string
	}{
		{KillSwitchModeAuto, true, false, false, "auto without a full-tunnel exit is off"},
		{KillSwitchModeAuto, true, true, true, "auto with a full-tunnel exit is on"},
		{KillSwitchModeAuto, false, true, false, "auto after a disconnect is off"},
		{KillSwitchModeOn, true, false, true, "on while connected"},
		{KillSwitchModeOn, false, false, false, "on after a deliberate disconnect is off"},
		{KillSwitchModeLockdown, false, false, true, "lockdown holds after a disconnect and with nothing connected"},
		{KillSwitchModeLockdown, true, true, true, "lockdown while connected"},
		{KillSwitchModeOff, true, true, false, "off is off, whatever the exit"},
	} {
		sw := &fakeSwitch{}
		k := newKSController(sw, t.TempDir())
		if err := k.SetMode(c.mode); err != nil {
			t.Fatal(err)
		}
		if err := k.SetTunnel(c.connected, c.fullTunnel); err != nil {
			t.Fatal(err)
		}
		if sw.armed != c.wantArmed {
			t.Errorf("%s: armed=%v", c.description, sw.armed)
		}
	}
}

func TestKillSwitchStateSaysBlockingWhenArmedWithoutATunnel(t *testing.T) {
	sw := &fakeSwitch{}
	k := newKSController(sw, t.TempDir())
	if k.State() != KillSwitchOff {
		t.Errorf("%s", k.State())
	}
	_ = k.SetMode(KillSwitchModeOn)
	_ = k.SetTunnel(true, false)
	if k.State() != KillSwitchArmed {
		t.Errorf("%s", k.State())
	}
	_ = k.SetMode(KillSwitchModeLockdown)
	_ = k.SetTunnel(false, false)
	if k.State() != KillSwitchBlocking {
		t.Errorf("%s", k.State())
	}
}

func TestKillSwitchModeSurvivesARestartAndLockdownIsRestoredAtStart(t *testing.T) {
	dir := t.TempDir()
	sw := &fakeSwitch{}
	k := newKSController(sw, dir)
	if err := k.SetMode(KillSwitchModeLockdown); err != nil {
		t.Fatal(err)
	}
	sw2 := &fakeSwitch{}
	k2 := newKSController(sw2, dir)
	if k2.Mode() != KillSwitchModeLockdown {
		t.Fatalf("mode %q", k2.Mode())
	}
	if err := k2.Restore(); err != nil || !sw2.armed {
		t.Errorf("lockdown was not put back at start: %v armed=%v", err, sw2.armed)
	}
	// A plain "on" does not outlive the connection it protected: a stale table of a killed service is
	// removed at the next start, so the machine is not left cut off by a service that is not there.
	_ = k2.SetMode(KillSwitchModeOn)
	sw3 := &fakeSwitch{armed: true}
	k3 := newKSController(sw3, dir)
	if err := k3.Restore(); err != nil || sw3.armed {
		t.Errorf("a stale table of mode on was kept: %v armed=%v", err, sw3.armed)
	}
}

func TestKillSwitchRefusesAModeItDoesNotKnow(t *testing.T) {
	k := newKSController(&fakeSwitch{}, t.TempDir())
	if err := k.SetMode("sometimes"); err == nil {
		t.Error("accepted")
	}
	if k.Mode() != KillSwitchModeAuto {
		t.Errorf("default mode %q", k.Mode())
	}
}

func TestKillSwitchPlanExemptsTheServicesMarkAndNamesTheTunnelInterface(t *testing.T) {
	sw := &fakeSwitch{}
	k := newKSController(sw, t.TempDir())
	_ = k.SetMode(KillSwitchModeLockdown)
	p := sw.plans[len(sw.plans)-1]
	if p.Iface != tunInterface || p.Mark == nil || *p.Mark != sockmark.ServiceMark || !p.DHCP || p.AllowLAN || p.Table != killSwitchTable {
		t.Errorf("%+v", p)
	}
	// Windows tells the service apart by its program.
	if p.AppPath == "" {
		t.Error("the plan does not name the service's program")
	}
	k.SetAllowLAN(true)
	if p := sw.plans[len(sw.plans)-1]; !p.AllowLAN {
		t.Error("allowing the local network did not reach the ruleset")
	}
}

func TestMeshTunnelArmsTheKillSwitchOnUpAndAFailureStopsTheNode(t *testing.T) {
	node := &fakeNode{}
	node.ready.Store(true)
	sw := &fakeSwitch{}
	tun := tunTunnel(t, &recordedRunner{}, func(context.Context, meshnode.Options) (nodeHandle, error) { return node, nil })
	tun.ks = newKSController(sw, t.TempDir())
	_ = tun.ks.SetMode(KillSwitchModeOn)
	if err := tun.Up(context.Background(), UpRequest{Method: MethodWireGuard, Key: testKey()}); err != nil {
		t.Fatal(err)
	}
	if !sw.armed || tun.KillSwitch() != KillSwitchArmed {
		t.Errorf("armed=%v state=%s", sw.armed, tun.KillSwitch())
	}
	if err := tun.Down(context.Background()); err != nil || sw.armed {
		t.Errorf("a deliberate Down left the switch armed: %v", err)
	}

	bad := &fakeSwitch{armErr: errors.New("nft missing")}
	node2 := &fakeNode{}
	node2.ready.Store(true)
	tun2 := tunTunnel(t, &recordedRunner{}, func(context.Context, meshnode.Options) (nodeHandle, error) { return node2, nil })
	tun2.ks = newKSController(bad, t.TempDir())
	tun2.ks.mode = KillSwitchModeOn
	if err := tun2.Up(context.Background(), UpRequest{Method: MethodWireGuard, Key: testKey()}); err == nil {
		t.Fatal("the tunnel came up although the kill switch the person asked for could not be armed")
	}
	if node2.stopped.Load() != 1 {
		t.Error("the node was left running")
	}
}

func TestMeshTunnelLockdownHoldsAfterDown(t *testing.T) {
	node := &fakeNode{}
	node.ready.Store(true)
	sw := &fakeSwitch{}
	tun := tunTunnel(t, &recordedRunner{}, func(context.Context, meshnode.Options) (nodeHandle, error) { return node, nil })
	tun.ks = newKSController(sw, t.TempDir())
	_ = tun.ks.SetMode(KillSwitchModeLockdown)
	_ = tun.Up(context.Background(), UpRequest{Method: MethodWireGuard, Key: testKey()})
	_ = tun.Down(context.Background())
	if !sw.armed || tun.KillSwitch() != KillSwitchBlocking {
		t.Errorf("armed=%v state=%s", sw.armed, tun.KillSwitch())
	}
}

func TestCoreSetsTheKillSwitchModeThroughTheTunnel(t *testing.T) {
	tun := &ksTunnel{}
	core, _ := signedInCore(t, tun)
	if err := core.SetKillSwitch("lockdown"); err != nil {
		t.Fatal(err)
	}
	if tun.mode != "lockdown" || core.State().KillSwitchMode != "lockdown" {
		t.Errorf("tunnel %q state %q", tun.mode, core.State().KillSwitchMode)
	}
	if err := core.SetKillSwitch("sometimes"); err == nil {
		t.Error("a bad mode was accepted")
	}
	// A tunnel without one says so instead of pretending.
	plain, _ := signedInCore(t, &fakeTunnel{})
	if err := plain.SetKillSwitch("on"); err == nil {
		t.Error("a tunnel with no kill switch accepted a mode")
	}
}

type ksTunnel struct {
	fakeTunnel
	mode string
}

func (k *ksTunnel) SetKillSwitchMode(m KillSwitchMode) error {
	if m != KillSwitchModeLockdown && m != KillSwitchModeOn {
		return errors.New("bad mode")
	}
	k.mode = string(m)
	return nil
}
func (k *ksTunnel) KillSwitchMode() KillSwitchMode { return KillSwitchMode(k.mode) }

func TestMarkServiceSocketsMarksTheProcessAndItsNameLookups(t *testing.T) {
	old := net.DefaultResolver
	defer func() { net.DefaultResolver = old; sockmark.Set(0) }()
	MarkServiceSockets()
	if sockmark.Get() != sockmark.ServiceMark {
		t.Errorf("mark %#x", sockmark.Get())
	}
	if net.DefaultResolver == old || net.DefaultResolver.Dial == nil || !net.DefaultResolver.PreferGo {
		t.Error("name lookups of the service are not marked")
	}
}
