package meshnode

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/portmap"
)

func TestRouterPortIsKeptOpen(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		at := netip.MustParseAddrPort("8.8.4.4:40000")
		var mu sync.Mutex
		var fail error
		released := 0
		var asked []uint16
		lease := portmap.Lease
		r := newRouterPort(func() uint16 { return 51820 })
		r.open = func(_ context.Context, port, wanted uint16) (*portmap.Mapping, error) {
			if port != 51820 {
				t.Errorf("asked for port %d", port)
			}
			mu.Lock()
			defer mu.Unlock()
			asked = append(asked, wanted)
			if fail != nil {
				return nil, fail
			}
			return &portmap.Mapping{External: at, Lease: lease, With: "test", Release: func(context.Context) error { released++; return nil }}, nil
		}
		const unknown = -1
		set := func(err error, d time.Duration) {
			mu.Lock()
			defer mu.Unlock()
			fail, lease = err, d
		}
		expect := func(after time.Duration, times int, open bool) {
			t.Helper()
			time.Sleep(after)
			synctest.Wait()
			mu.Lock()
			defer mu.Unlock()
			if times != unknown && len(asked) != times || r.address().IsValid() != open {
				t.Fatalf("asked %d times, open: %v; want %d, %v", len(asked), r.address(), times, open)
			}
		}
		ctx, stop := context.WithCancel(t.Context())
		done := make(chan struct{})
		go func() { defer close(done); r.run(ctx) }()
		expect(24*time.Hour, 0, false) // nobody wants it
		if r.report() != nil {
			t.Fatal("a report without a wish")
		}
		r.want(true)
		expect(time.Second, 1, true)
		expect(routerRenew, 2, true)
		if asked[0] != 0 || asked[1] != 40000 {
			t.Fatalf("asked for %v: the port the router gave is to be kept", asked)
		}

		set(errors.New("no answer"), portmap.Lease)
		expect(routerRenew, 3, true) // once is nothing
		expect(routerRetry, 4, false)
		expect(2*routerRetry, 5, false)
		expect(24*time.Hour, unknown, false)
		if n := len(asked); n < 24 || n > 40 {
			t.Fatalf("asked %d times in a day without a router", n)
		}

		// The computer comes to a network with a router: at once.
		n := len(asked)
		set(nil, portmap.Lease)
		r.networkChanged()
		expect(0, n+1, true)

		// A router with a short lease.
		set(nil, 2*time.Minute)
		r.askAgain()
		expect(0, n+2, true)
		expect(time.Minute+time.Second, n+3, true)

		// Switched off: closed at once, and not asked for again.
		r.want(false)
		expect(24*time.Hour, n+3, false)
		if released != 1 || r.report() != nil {
			t.Fatalf("released %d times, report %v", released, r.report())
		}
		stop()
		<-done
	})
}

func TestRouterPortIsClosedAtTheEnd(t *testing.T) {
	released := false
	r := newRouterPort(func() uint16 { return 1 })
	r.want(true)
	ctx, stop := context.WithCancel(t.Context())
	r.open = func(context.Context, uint16, uint16) (*portmap.Mapping, error) {
		return &portmap.Mapping{External: netip.MustParseAddrPort("8.8.4.4:1"), Lease: portmap.Lease, Release: func(ctx context.Context) error {
			released = ctx.Err() == nil
			return nil
		}}, nil
	}
	done := make(chan struct{})
	go func() { defer close(done); r.run(ctx) }()
	for !r.address().IsValid() {
		time.Sleep(time.Millisecond)
	}
	stop()
	<-done
	if !released || r.address().IsValid() {
		t.Fatal("the port stays open")
	}
}

func TestRouterPortSaysWhatTheRouterAnswered(t *testing.T) {
	for want, err := range map[control.RouterPortState]error{
		{State: "none"}:   portmap.ErrNoRouter,
		{State: "inside"}: fmt.Errorf("%w: it has the address 10.0.0.2", portmap.ErrInside),
		{State: "refused", With: "UPnP", Code: 725}: errors.Join(errors.New("no NAT-PMP"), &portmap.Refused{With: "UPnP", Code: 725}),
	} {
		r := newRouterPort(func() uint16 { return 1 })
		r.want(true)
		r.settle(nil, err, 1)
		if got := r.report(); *got != want {
			t.Errorf("%v: %+v, want %+v", err, *got, want)
		}
	}
	var none *routerPort
	none.want(true)
	none.networkChanged()
	none.run(t.Context())
	if none.report() != nil || none.address().IsValid() {
		t.Fatal("a node that may not ask says something")
	}
}

// The answer of the router before is not kept in the next network.
func TestRouterPortOfAnotherNetworkIsForgotten(t *testing.T) {
	r := newRouterPort(func() uint16 { return 1 })
	r.want(true)
	r.networkChanged()
	r.settle(&portmap.Mapping{External: netip.MustParseAddrPort("8.8.4.4:1")}, nil, 0)
	if r.address().IsValid() {
		t.Fatal("kept")
	}
}

// A port that the node no longer counts on may still be open.
func TestRouterPortForgottenIsClosedAllTheSame(t *testing.T) {
	for name, forget := range map[string]func(*routerPort){
		"the network changed": func(r *routerPort) { r.networkChanged() },
		"the router is busy":  func(r *routerPort) { r.askAgain() },
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				var mu sync.Mutex
				busy, open := false, false
				r := newRouterPort(func() uint16 { return 1 })
				set := func(is bool) { mu.Lock(); defer mu.Unlock(); busy = is }
				answer := func(then bool) error {
					mu.Lock()
					defer mu.Unlock()
					if busy {
						return errors.New("busy")
					}
					open = then
					return nil
				}
				still := func() bool { mu.Lock(); defer mu.Unlock(); return open }
				r.open = func(context.Context, uint16, uint16) (*portmap.Mapping, error) {
					if err := answer(true); err != nil {
						return nil, err
					}
					return &portmap.Mapping{External: netip.MustParseAddrPort("8.8.4.4:1"), Lease: portmap.Lease, Release: func(context.Context) error { return answer(false) }}, nil
				}
				ctx, stop := context.WithCancel(t.Context())
				done := make(chan struct{})
				go func() { defer close(done); r.run(ctx) }()
				r.want(true)
				time.Sleep(time.Second)
				set(true)
				forget(r)
				time.Sleep(2 * time.Minute)
				if r.address().IsValid() || !still() {
					t.Fatal("the test is not in the state it wants")
				}
				r.want(false)
				time.Sleep(time.Second) // still busy
				set(false)
				time.Sleep(routerRetry)
				synctest.Wait()
				if still() {
					t.Fatal("the port stays open at the router")
				}
				stop()
				<-done
			})
		})
	}
}

func TestRouterPortIsNotClosedAfterItsLease(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newRouterPort(func() uint16 { return 1 })
		r.settle(&portmap.Mapping{External: netip.MustParseAddrPort("8.8.4.4:1"), Lease: time.Hour, Release: func(context.Context) error {
			t.Error("asked for a port that may be another one's")
			return nil
		}}, nil, 0)
		time.Sleep(time.Hour)
		if r.close(t.Context()) {
			t.Error("something is left")
		}
	})
}

// The router opened a port, not as it was asked, and did not close it: it is closed when the switch goes off.
func TestRouterPortThatWasNotTakenIsClosed(t *testing.T) {
	r := newRouterPort(func() uint16 { return 1 })
	r.want(true)
	closed := 0
	left := &portmap.Mapping{External: netip.MustParseAddrPort("8.8.4.4:1"), Lease: portmap.Lease, Release: func(context.Context) error { closed++; return nil }}
	r.settle(nil, fmt.Errorf("no: %w", &portmap.Unclosed{Mapping: left, Why: errors.New("no end")}), 1)
	if r.address().IsValid() || r.close(t.Context()) || closed != 1 {
		t.Fatalf("closed %d times", closed)
	}
}

// The router with the port may be gone for good.
func TestRouterPortIsAskedForLessAndLess(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newRouterPort(func() uint16 { return 1 })
		var asked atomic.Int32
		r.settle(&portmap.Mapping{External: netip.MustParseAddrPort("8.8.4.4:1"), Lease: 1000 * time.Hour, Release: func(context.Context) error {
			asked.Add(1)
			return errors.New("no answer")
		}}, nil, 0)
		ctx, stop := context.WithCancel(t.Context())
		done := make(chan struct{})
		go func() { defer close(done); r.run(ctx) }()
		time.Sleep(24 * time.Hour)
		synctest.Wait()
		if n := asked.Load(); n < 24 || n > 40 {
			t.Errorf("asked %d times in a day", n)
		}
		stop()
		<-done
	})
}
