package clientcore

import (
	"context"
	"errors"
	"sync"
	"testing"
)

type fakeExitConsole struct {
	*fakeConsole
	mu      sync.Mutex
	state   ExitList
	refuse  error
	chosen  []ExitChoice
	listErr error
}

func (f *fakeExitConsole) Exits(context.Context, string) (*ExitList, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.listErr != nil {
		return nil, f.listErr
	}
	st := f.state
	return &st, nil
}

func (f *fakeExitConsole) ChooseExit(_ context.Context, _ string, c ExitChoice) (*ExitList, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.refuse != nil {
		return nil, f.refuse
	}
	f.chosen = append(f.chosen, c)
	if c.AllowLAN != nil {
		f.state.AllowLAN = *c.AllowLAN
	}
	if c.SetExit {
		f.state.Selected = nil
		if c.NodeID != "" {
			for i := range f.state.Exits {
				if f.state.Exits[i].NodeID == c.NodeID {
					f.state.Selected = &f.state.Exits[i]
				}
			}
		}
	}
	st := f.state
	return &st, nil
}

func exitFixture() *fakeExitConsole {
	return &fakeExitConsole{
		fakeConsole: &fakeConsole{polls: []PollResult{approved()}},
		state: ExitList{CanChoose: true, Exits: []ExitInfo{
			{NodeID: "pk_aaaaaaaaaaaaaaaa", Name: "milano", Kind: "node", Online: true},
			{NodeID: "pk_bbbbbbbbbbbbbbbb", Name: "roma", Kind: "node", Online: true},
		}},
	}
}

func signedInWith(t *testing.T, console Console, tun Tunnel) (*Core, *memStore) {
	t.Helper()
	core, st := newCore(t, console, &fakeEnroller{}, tun)
	if err := core.SignIn(context.Background()); err != nil {
		t.Fatal(err)
	}
	waitPhase(t, core, PhaseDisconnected)
	return core, st
}

func TestCoreListsTheExitsTheConsoleOffers(t *testing.T) {
	core, _ := signedInWith(t, exitFixture(), &fakeTunnel{})
	l, err := core.ListExits(context.Background())
	if err != nil || len(l.Exits) != 2 || !l.CanChoose {
		t.Fatalf("%+v %v", l, err)
	}
}

func TestChoosingAnExitGoesThroughTheConsoleByNameAndShowsInTheState(t *testing.T) {
	con := exitFixture()
	core, _ := signedInWith(t, con, &fakeTunnel{})
	if err := core.ChooseExit(context.Background(), "roma"); err != nil {
		t.Fatal(err)
	}
	st := core.State()
	if st.Exit != "roma" || st.ExitNodeID != "pk_bbbbbbbbbbbbbbbb" {
		t.Errorf("state %+v", st)
	}
	if len(con.chosen) != 1 || con.chosen[0].NodeID != "pk_bbbbbbbbbbbbbbbb" || !con.chosen[0].SetExit {
		t.Errorf("the console was told %+v", con.chosen)
	}
	if err := core.ChooseExit(context.Background(), ""); err != nil {
		t.Fatal(err)
	}
	if st := core.State(); st.Exit != "" || st.ExitNodeID != "" {
		t.Errorf("not cleared: %+v", st)
	}
	if err := core.ChooseExit(context.Background(), "atlantis"); err == nil {
		t.Error("an exit the console does not offer was accepted")
	}
}

func TestAnExitTheConsoleRefusesChangesNothingHere(t *testing.T) {
	con := exitFixture()
	core, _ := signedInWith(t, con, &fakeTunnel{})
	con.refuse = &ConsoleError{Status: 403, Code: "exit_not_permitted"}
	if err := core.ChooseExit(context.Background(), "milano"); err == nil {
		t.Fatal("a refused choice was accepted")
	}
	if st := core.State(); st.Exit != "" || st.ExitNodeID != "" {
		t.Errorf("a refused choice changed the state: %+v", st)
	}
}

func TestTheChoiceSurvivesARestartAndIsForgottenAtSignOut(t *testing.T) {
	con := exitFixture()
	core, store := signedInWith(t, con, &fakeTunnel{})
	if err := core.ChooseExit(context.Background(), "milano"); err != nil {
		t.Fatal(err)
	}
	if err := core.SetAllowLAN(context.Background(), true); err != nil {
		t.Fatal(err)
	}
	again, err := New(Config{Platform: "linux", DeviceName: "Test box", Console: con, Enroller: &fakeEnroller{}, Tunnel: &fakeTunnel{}, Store: store, Sleep: instantSleep})
	if err != nil {
		t.Fatal(err)
	}
	if st := again.State(); st.Exit != "milano" || !st.AllowLAN || st.ExitNodeID != "pk_aaaaaaaaaaaaaaaa" {
		t.Errorf("after a restart %+v", st)
	}
	if err := again.SignOut(context.Background(), true); err != nil {
		t.Fatal(err)
	}
	if st := again.State(); st.Exit != "" || st.AllowLAN {
		t.Errorf("signed out but still holding %+v", st)
	}
}

func TestConnectHandsTheExitAndTheLANChoiceToTheTunnel(t *testing.T) {
	tun := &fakeTunnel{}
	core, _ := signedInWith(t, exitFixture(), tun)
	_ = core.ChooseExit(context.Background(), "milano")
	_ = core.SetAllowLAN(context.Background(), true)
	if err := core.Connect(context.Background()); err != nil {
		t.Fatal(err)
	}
	if tun.lastReq.ExitNodeID != "pk_aaaaaaaaaaaaaaaa" || !tun.lastReq.AllowLAN {
		t.Errorf("the tunnel was asked for %+v", tun.lastReq)
	}
}

func TestConnectFollowsTheConsoleWhenItNoLongerAllowsTheExit(t *testing.T) {
	con := exitFixture()
	tun := &fakeTunnel{}
	core, _ := signedInWith(t, con, tun)
	_ = core.ChooseExit(context.Background(), "milano")
	con.mu.Lock()
	con.state.Selected = nil // the person lost the right
	con.mu.Unlock()
	if err := core.Connect(context.Background()); err != nil {
		t.Fatal(err)
	}
	if tun.lastReq.ExitNodeID != "" || core.State().Exit != "" {
		t.Errorf("the tunnel still got an exit the console withdrew: %+v / %+v", tun.lastReq, core.State())
	}
}

// An exit that is blocked or gone at the console leaves no way out, not the open one, until the person chooses.
func TestAnExitThatIsGoneAtTheConsoleDoesNotOpenTheWay(t *testing.T) {
	con := exitFixture()
	tun := &fakeTunnel{}
	core, _ := signedInWith(t, con, tun)
	_ = core.ChooseExit(context.Background(), "milano")
	con.mu.Lock()
	con.state.Selected, con.state.Exits = nil, con.state.Exits[1:]
	con.mu.Unlock()
	if err := core.SetAllowLAN(context.Background(), true); err != nil {
		t.Fatal(err)
	}
	if err := core.Connect(context.Background()); err != nil {
		t.Fatal(err)
	}
	if st := core.State(); tun.lastReq.ExitNodeID != "pk_aaaaaaaaaaaaaaaa" || !tun.lastReq.AllowLAN || st.Exit != "milano" {
		t.Errorf("the tunnel was asked for %+v, the state is %+v", tun.lastReq, st)
	}
	if err := core.ChooseExit(context.Background(), ""); err != nil {
		t.Fatal(err)
	}
	if st := core.State(); st.ExitNodeID != "" {
		t.Errorf("the person chose none and still has %q", st.ExitNodeID)
	}
}

func TestConnectKeepsTheLocalChoiceWhenTheConsoleCannotBeReached(t *testing.T) {
	con := exitFixture()
	tun := &fakeTunnel{}
	core, _ := signedInWith(t, con, tun)
	_ = core.ChooseExit(context.Background(), "milano")
	con.listErr = errors.New("console unreachable")
	if err := core.Connect(context.Background()); err != nil {
		t.Fatal(err)
	}
	if tun.lastReq.ExitNodeID != "pk_aaaaaaaaaaaaaaaa" {
		t.Errorf("an exit that was chosen was dropped because the console was out of reach: %+v", tun.lastReq)
	}
}
