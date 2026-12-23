package meshnode

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
)

type decoyBench struct {
	*decoyWatch
	reports   chan control.DecoyReport
	refuse    atomic.Bool
	listens   atomic.Uint32
	installed atomic.Bool
}

func newDecoyBench(t *testing.T) *decoyBench {
	t.Helper()
	decoys, err := dataplane.NewDecoys()
	if err != nil {
		t.Fatal(err)
	}
	b := &decoyBench{reports: make(chan control.DecoyReport, 16)}
	b.decoyWatch = &decoyWatch{
		decoys: decoys, wanted: make(chan []uint16, 1),
		install: func(d *dataplane.Decoys) { b.installed.Store(d != nil) },
		taken:   func(port uint16) bool { return uint32(port) == b.listens.Load() },
		check:   20 * time.Millisecond, settle: time.Millisecond, gap: time.Millisecond,
		send: func(_ context.Context, r control.DecoyReport) error {
			if b.refuse.Load() {
				return errors.New("no connection")
			}
			b.reports <- r
			return nil
		},
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { b.run(ctx); close(done) }()
	t.Cleanup(func() { cancel(); <-done })
	return b
}

func (b *decoyBench) next(t *testing.T) control.DecoyReport {
	t.Helper()
	select {
	case r := <-b.reports:
		return r
	case <-time.After(5 * time.Second):
		t.Fatal("no report")
		return control.DecoyReport{}
	}
}

func (b *decoyBench) quiet(t *testing.T) {
	t.Helper()
	select {
	case r := <-b.reports:
		t.Fatalf("a report nobody needs: %+v", r)
	case <-time.After(100 * time.Millisecond):
	}
}

func TestDecoysNeverTakeAPortSomethingUses(t *testing.T) {
	b := newDecoyBench(t)
	b.set(nil)
	b.quiet(t) // a node without decoys says nothing about them
	b.listens.Store(445)
	b.set([]uint16{445, 3389})
	r := b.next(t)
	if !slices.Equal(r.Active, []uint16{3389}) || !slices.Equal(r.InUse, []uint16{445}) || !b.installed.Load() {
		t.Fatalf("%+v", r)
	}
	b.quiet(t)
	b.listens.Store(3389) // a service that started later
	r = b.next(t)
	if len(r.InUse) == 2 { // the change came between the looks at the two ports; the next look sees it whole
		r = b.next(t)
	}
	if !slices.Equal(r.Active, []uint16{445}) || !slices.Equal(r.InUse, []uint16{3389}) {
		t.Fatalf("%+v", r)
	}
	b.set(nil)
	if r = b.next(t); len(r.Active)+len(r.InUse) != 0 || b.installed.Load() {
		t.Fatalf("%+v", r)
	}
}

func TestDecoyTouchesWaitForTheControlPlane(t *testing.T) {
	b := newDecoyBench(t)
	b.set([]uint16{22})
	b.next(t)
	b.refuse.Store(true)
	at := time.Now().Add(-90 * time.Second)
	b.decoys.PutBack([]dataplane.DecoyTouch{{Peer: netip.MustParseAddr("100.64.0.7"), Port: 22, Opened: 2, Spoke: 1, First: at, Last: at.Add(time.Minute)}})
	b.set([]uint16{22, 23}) // a change, so that the refused report is tried
	time.Sleep(50 * time.Millisecond)
	b.refuse.Store(false)
	r := b.next(t)
	if len(r.Touches) != 1 {
		t.Fatalf("%+v", r)
	}
	if got := r.Touches[0]; got.PeerAddress != "100.64.0.7" || got.Port != 22 || got.Opened != 2 || got.Spoke != 1 ||
		got.FirstSecondsAgo < 90 || got.FirstSecondsAgo > 100 || got.LastSecondsAgo < 30 || got.LastSecondsAgo > 40 {
		t.Fatalf("%+v", got)
	}
	b.quiet(t)
}

func TestListeningSeesAService(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := uint16(ln.Addr().(*net.TCPAddr).Port)
	own := []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}
	if !listening(own, port) {
		t.Fatal("a service that listens was not seen")
	}
	ln.Close()
	if listening(own, port) {
		t.Fatal("a closed port counts as used")
	}
}
