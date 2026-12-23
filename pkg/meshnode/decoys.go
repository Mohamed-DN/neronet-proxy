package meshnode

import (
	"context"
	"log"
	"net"
	"net/netip"
	"slices"
	"strconv"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
)

// Decoys (ADR 0055): the control plane names TCP ports of this node that nobody has a reason to use, the data plane
// answers and counts who tries them (dataplane.Decoys), and this file tells the control plane.
//
// A port where something really listens never becomes a decoy: the data plane would cut that service off. The node
// looks before it sets one and again every decoyCheckInterval, and says which ones it left alone.

// DecoyCapability tells the control plane that this node can hold decoys.
const DecoyCapability = "decoy-v1"

const (
	decoyCheckInterval = time.Minute
	// decoySettle lets the data that follows a connection arrive before the first word about it.
	decoySettle = time.Second
	// decoyReportGap is the least time between two reports, and the wait after one that failed.
	decoyReportGap = 5 * time.Second
	decoyDialTime  = time.Second
)

// withDecoys adds the capability to a node whose data plane can answer: one that has a wake for its own packets
// (not a phone, whose tunnel belongs to the system) and a control plane to tell.
func withDecoys(c control.CapabilityDesc, able bool) control.CapabilityDesc {
	if !able {
		return c
	}
	c.Capabilities = append(slices.Clone(c.Capabilities), DecoyCapability)
	return c
}

type decoyWatch struct {
	decoys *dataplane.Decoys
	// install is dev.SetDecoys. A node without a decoy has none installed and its packets take the usual way.
	install func(*dataplane.Decoys)
	// taken says whether something on this node listens on a port.
	taken  func(port uint16) bool
	send   func(ctx context.Context, report control.DecoyReport) error
	wanted chan []uint16

	check, settle, gap time.Duration
}

func newDecoyWatch(dev *dataplane.Device, client *control.Client, echoPort uint16) (*decoyWatch, error) {
	decoys, err := dataplane.NewDecoys()
	if err != nil {
		return nil, err
	}
	taken := func(port uint16) bool { return port == echoPort }
	if dev.Mode() == dataplane.ModeTUN {
		taken = func(port uint16) bool { return listening(dev.Addresses(), port) }
	}
	return &decoyWatch{
		decoys: decoys, install: dev.SetDecoys, taken: taken, send: client.ReportDecoys, wanted: make(chan []uint16, 1),
		check: decoyCheckInterval, settle: decoySettle, gap: decoyReportGap,
	}, nil
}

// listening reports whether a connection to one of this host's own overlay addresses is accepted. It does not pass
// the tunnel, so it meets the service and never a decoy.
func listening(addrs []netip.Prefix, port uint16) bool {
	for _, a := range addrs {
		c, err := net.DialTimeout("tcp", net.JoinHostPort(a.Addr().String(), strconv.Itoa(int(port))), decoyDialTime)
		if err == nil {
			_ = c.Close()
			return true
		}
	}
	return false
}

// set takes the decoys of a new document. It never waits: only the last document counts.
func (w *decoyWatch) set(ports []uint16) {
	if w == nil {
		return
	}
	select {
	case <-w.wanted:
	default:
	}
	w.wanted <- slices.Clone(ports)
}

// run keeps the decoys as the last document says and reports what happens to them, until ctx ends.
func (w *decoyWatch) run(ctx context.Context) {
	check := time.NewTicker(w.check)
	defer check.Stop()
	var wanted []uint16
	var told control.DecoyReport
	known, retry := false, false
	for {
		var again <-chan time.Time
		if retry {
			again = time.After(w.gap)
		}
		select {
		case <-ctx.Done():
			return
		case wanted = <-w.wanted:
			known = true
		case <-w.decoys.Changed():
			sleepCtx(ctx, w.settle)
		case <-check.C:
		case <-again:
		}
		report := w.apply(wanted)
		if !known || (len(wanted) == 0 && len(told.Active)+len(told.InUse) == 0 && !retry) {
			continue
		}
		touches := w.decoys.Take()
		if !retry && len(touches) == 0 && slices.Equal(report.Active, told.Active) && slices.Equal(report.InUse, told.InUse) {
			continue
		}
		report.Touches = wireTouches(touches, time.Now())
		sendCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		err := w.send(sendCtx, report)
		cancel()
		if err != nil {
			w.decoys.PutBack(touches)
			if !retry {
				log.Printf("[SOVEREIGN-NODE] Decoys: the control plane could not be told, trying again: %v", err)
			}
			retry = true
			continue
		}
		told, retry = report, false
		sleepCtx(ctx, w.gap)
	}
}

// apply sets the ports that are free and says which are and which are not.
func (w *decoyWatch) apply(wanted []uint16) control.DecoyReport {
	report := control.DecoyReport{Active: []uint16{}, InUse: []uint16{}}
	for _, port := range wanted {
		if w.taken(port) {
			report.InUse = append(report.InUse, port)
		} else {
			report.Active = append(report.Active, port)
		}
	}
	if err := w.decoys.SetPorts(report.Active); err != nil {
		log.Printf("[SOVEREIGN-NODE] Decoys: %v", err)
		report.Active = []uint16{}
	}
	if len(report.Active) > 0 {
		w.install(w.decoys)
	} else {
		w.install(nil)
	}
	return report
}

func wireTouches(touches []dataplane.DecoyTouch, now time.Time) []control.DecoyTouch {
	ago := func(at time.Time) uint32 { return uint32(max(now.Sub(at), 0) / time.Second) }
	out := make([]control.DecoyTouch, 0, len(touches))
	for _, t := range touches {
		out = append(out, control.DecoyTouch{
			PeerAddress: t.Peer.String(), Port: t.Port, Opened: t.Opened, Spoke: t.Spoke,
			FirstSecondsAgo: ago(t.First), LastSecondsAgo: ago(t.Last),
		})
	}
	return out
}
