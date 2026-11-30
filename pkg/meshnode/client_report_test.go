package meshnode

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
)

func TestClientReportDecoratorAddsTheReportAndNilAddsNothing(t *testing.T) {
	if clientReportDecorator(nil) != nil || clientReportKey(nil) != nil {
		t.Fatal("no report function must give no decorator and no key")
	}
	want := &control.ClientTransport{Method: control.ClientMethodRelay, SinceUnix: 7, UDPFailedReason: control.UDPFailedNoHandshake}
	var req control.HeartbeatRequest
	clientReportDecorator(func() *control.ClientTransport { return want })(&req)
	if req.ClientTransport != want {
		t.Errorf("the heartbeat carries %+v", req.ClientTransport)
	}
	var none control.HeartbeatRequest
	clientReportDecorator(func() *control.ClientTransport { return nil })(&none)
	if none.ClientTransport != nil {
		t.Errorf("a nil report became %+v", none.ClientTransport)
	}
}

func TestClientReportKeyIgnoresTimeButNotMethodReasonOrExit(t *testing.T) {
	cur := &control.ClientTransport{Method: control.ClientMethodUDP, SinceUnix: 1}
	key := clientReportKey(func() *control.ClientTransport { c := *cur; return &c })
	base := key()
	cur.SinceUnix = 99
	if key() != base {
		t.Error("the time since changed the key: a beat would go out for nothing")
	}
	for name, mutate := range map[string]func(){
		"method": func() { cur.Method = control.ClientMethodRelay },
		"reason": func() { cur.UDPFailedReason = control.UDPFailedWentQuiet },
		"exit":   func() { cur.ExitState = control.ExitStateNotAnswering },
	} {
		before := key()
		mutate()
		if key() == before {
			t.Errorf("a change of %s did not change the key", name)
		}
	}
}

func TestABeatGoesOutWhenWhatTheAppReportsChanges(t *testing.T) {
	var method atomic.Value
	method.Store("udp")
	extra := func() string { return method.Load().(string) }
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ticks := make(chan time.Time) // never ticks: only a change can beat
	beat := beatsOrHomeChanges(ctx, ticks, &netmapHolder{}, 5*time.Millisecond, extra)
	select {
	case <-beat:
		t.Fatal("a beat went out with nothing changed")
	case <-time.After(60 * time.Millisecond):
	}
	method.Store("relay")
	select {
	case <-beat:
	case <-time.After(2 * time.Second):
		t.Fatal("a move to the relay did not send a heartbeat")
	}
}
