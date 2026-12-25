package meshnode

import (
	"context"
	"net"
	"net/netip"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
)

type heardChecks chan control.ServiceCheckResult

func (h heardChecks) SendServiceCheck(_ context.Context, r control.ServiceCheckResult) error {
	h <- r
	return nil
}

func TestTheNodeSaysWhetherAServiceAnswers(t *testing.T) {
	a := newOverlayNode(t, "100.64.0.73/10")
	m := managerFor(t, a)
	printer := thing(t)
	m.lan = newLANShares([]netip.Prefix{netip.MustParsePrefix("192.168.1.0/24")}, a.dev.LocalAddr(), a.dev.Listen, m.lanAdmits)
	m.lan.dial = func(ctx context.Context, network, address string) (net.Conn, error) {
		if address == "192.168.1.50:9100" {
			return (&net.Dialer{}).DialContext(ctx, network, printer.Addr().String())
		}
		return nil, &net.OpError{Op: "dial", Err: net.ErrClosed}
	}
	m.lan.add([]control.LANShare{{Port: 7001, Host: "192.168.1.50", HostPort: 9100}, {Port: 7002, Host: "192.168.1.51", HostPort: 9100, Wake: true}})
	t.Cleanup(m.lan.close)

	h := &netmapHolder{}
	h.set(m)
	heard := make(heardChecks, 8)
	// Port 7003 belongs to nothing here: this node runs without an interface of the system, so it cannot say.
	h.checkServices(t.Context(), heard, []control.ServiceCheck{{ID: "a", Port: 7001}, {ID: "b", Port: 7002}, {ID: "c", Port: 7003}})
	got := map[string]bool{}
	for range 2 {
		select {
		case r := <-heard:
			got[r.ID] = r.Answers
		case <-time.After(10 * time.Second):
			t.Fatalf("only %v was reported", got)
		}
	}
	if answers, ok := got["a"]; !ok || !answers {
		t.Errorf("the printer answers: %v", got)
	}
	if answers, ok := got["b"]; !ok || answers {
		t.Errorf("nothing answers there: %v", got)
	}
	select {
	case r := <-heard:
		t.Errorf("said %+v about a port it knows nothing of", r)
	case <-time.After(200 * time.Millisecond):
	}
}
