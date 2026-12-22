package clientcore

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/sovereign/proxy/v4/pkg/meshnode"
)

func TestAFailedConnectionSaysWhy(t *testing.T) {
	registration := func(text string) error { return &meshnode.RegistrationError{Err: errors.New(text)} }
	refused := registration("control plane refused registration: status 403: no")
	silent := registration("dial tcp: connection refused")
	noNetmap := fmt.Errorf("%w: %w", ErrNoNetmap, context.DeadlineExceeded)
	notAdmitted := fmt.Errorf("%w: %w", ErrNotAdmitted, context.DeadlineExceeded)
	for name, c := range map[string]struct {
		udp, wss error
		want     Failure
	}{
		"console silent":           {silent, silent, FailureConsole},
		"console broken":           {registration("x: status 502"), silent, FailureConsole},
		"refused once is refused":  {silent, refused, FailureRefused},
		"accepted, no network":     {noNetmap, noNetmap, FailureConsole},
		"accepted, then refused":   {noNetmap, notAdmitted, FailureNotAdmitted},
		"something else":           {errors.New("a"), errors.New("b"), ""},
		"the console, then a path": {ErrNoHandshake, silent, FailureConsole},
	} {
		tun := &fakeTunnel{failures: map[Method]error{MethodWireGuard: c.udp, MethodWireGuardWSS: c.wss}}
		core, _ := signedInCore(t, tun)
		if err := core.Connect(context.Background()); !errors.Is(err, ErrNoMethod) {
			t.Fatalf("%s: got %v", name, err)
		}
		if st := core.State(); st.Phase != PhaseFailed || st.Failure != c.want || strings.TrimSpace(st.Message) == "" {
			t.Errorf("%s: phase %s failure %q message %q", name, st.Phase, st.Failure, st.Message)
		}
		if err := core.Disconnect(context.Background()); err != nil || core.State().Failure != "" || core.State().Message != "" {
			t.Errorf("%s: after giving up: %v %+v", name, err, core.State())
		}
		// The next attempt that works leaves no reason behind.
		tun.failures = nil
		if err := core.Connect(context.Background()); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if st := core.State(); st.Failure != "" {
			t.Errorf("%s: %q stayed after a connection", name, st.Failure)
		}
	}
}

// secondTry fails with silence until it is asked to stay up without proof, and then with err.
type secondTry struct {
	*fakeTunnel
	err error
}

func (t secondTry) Up(ctx context.Context, r UpRequest) error {
	if r.Unverified {
		return t.err
	}
	return ErrNoHandshake
}

func TestTheSecondTrySaysWhatWentWrong(t *testing.T) {
	core, _ := signedInCore(t, secondTry{&fakeTunnel{}, &meshnode.RegistrationError{Err: errors.New("dial tcp: refused")}})
	if err := core.Connect(context.Background()); !errors.Is(err, ErrNoMethod) || core.State().Failure != FailureConsole {
		t.Errorf("got %v, failure %q", err, core.State().Failure)
	}
	core, _ = signedInCore(t, secondTry{&fakeTunnel{}, ErrRevoked})
	if err := core.Connect(context.Background()); !errors.Is(err, ErrRevoked) || core.State().Phase != PhaseSignedOut {
		t.Errorf("got %v, phase %s", err, core.State().Phase)
	}
}
