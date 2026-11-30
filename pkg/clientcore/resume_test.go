package clientcore

import (
	"context"
	"errors"
	"testing"
	"time"
)

// restarted makes a second core on the same store, the way a service start does after a stop.
func restarted(t *testing.T, store *memStore, tun Tunnel) *Core {
	t.Helper()
	core, err := New(Config{Platform: "linux", DeviceName: "Test box", Console: &fakeConsole{}, Enroller: &fakeEnroller{}, Tunnel: tun, Store: store, Sleep: instantSleep, PerAttempt: time.Second})
	if err != nil {
		t.Fatal(err)
	}
	return core
}

func TestAConnectedTunnelComesBackAfterARestart(t *testing.T) {
	core, store := signedInCore(t, &fakeTunnel{})
	core.EnableResume()
	if err := core.Connect(context.Background()); err != nil {
		t.Fatal(err)
	}
	// The service stops (not a Disconnect) and starts again on the same keys.
	tun := &fakeTunnel{}
	again := restarted(t, store, tun)
	again.EnableResume()
	if again.State().Phase != PhaseDisconnected {
		t.Fatalf("phase after a restart: %s", again.State().Phase)
	}
	again.Resume(context.Background())
	if again.State().Phase != PhaseConnected || !tun.up {
		t.Errorf("not resumed: %+v", again.State())
	}
}

func TestADisconnectIsNotResumed(t *testing.T) {
	core, store := signedInCore(t, &fakeTunnel{})
	core.EnableResume()
	if err := core.Connect(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := core.Disconnect(context.Background()); err != nil {
		t.Fatal(err)
	}
	tun := &fakeTunnel{}
	again := restarted(t, store, tun)
	again.EnableResume()
	again.Resume(context.Background())
	if again.State().Phase != PhaseDisconnected || tun.up {
		t.Errorf("a tunnel the person took down came back: %+v", again.State())
	}
}

func TestResumeIsOffUnlessEnabled(t *testing.T) {
	core, store := signedInCore(t, &fakeTunnel{})
	if err := core.Connect(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := store.LoadKey(aliasResume); err == nil {
		t.Error("a core without resuming remembered the connection")
	}
	again := restarted(t, store, &fakeTunnel{})
	again.Resume(context.Background())
	if again.State().Phase != PhaseDisconnected {
		t.Errorf("%s", again.State().Phase)
	}
}

func TestResumeRetriesUntilTheTunnelComesUp(t *testing.T) {
	core, store := signedInCore(t, &fakeTunnel{})
	core.EnableResume()
	if err := core.Connect(context.Background()); err != nil {
		t.Fatal(err)
	}
	tun := &flakyTunnel{fakeTunnel: fakeTunnel{}, failFor: 3}
	again := restarted(t, store, tun)
	again.EnableResume()
	again.Resume(context.Background())
	if again.State().Phase != PhaseConnected || tun.calls < 4 {
		t.Errorf("phase %s after %d tries", again.State().Phase, tun.calls)
	}
}

func TestASignOutForgetsTheWish(t *testing.T) {
	core, store := signedInCore(t, &fakeTunnel{})
	core.EnableResume()
	if err := core.Connect(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := core.SignOut(context.Background(), true); err != nil {
		t.Fatal(err)
	}
	if _, err := store.LoadKey(aliasResume); err == nil {
		t.Error("the wish to be connected outlived the sign-out")
	}
}

// flakyTunnel fails the first failFor tries on every method.
type flakyTunnel struct {
	fakeTunnel
	failFor int
	calls   int
}

func (f *flakyTunnel) Up(ctx context.Context, r UpRequest) error {
	f.mu.Lock()
	f.calls++
	n := f.calls
	f.mu.Unlock()
	if n <= f.failFor {
		return errors.New("network not ready")
	}
	return f.fakeTunnel.Up(ctx, r)
}
