package meshnode

import (
	"context"
	"log"
	"net"
	"net/netip"
	"slices"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
)

// Somebody cannot open a service of this node and wonders why (ADR 0079). The control plane knows whether their device is
// connected, whether they may and whether this computer is on. Only this computer can say whether the program answers.

// ServiceCheckCapability tells the control plane that this node can look.
const ServiceCheckCapability = "service-check-v1"

const (
	// maxServiceChecks bounds what one answer of the control plane can have this node look at.
	maxServiceChecks = 8
	serviceCheckTime = 5 * time.Second
)

type serviceCheckReporter interface {
	SendServiceCheck(ctx context.Context, result control.ServiceCheckResult) error
}

// checkServices looks whether the programs answer and reports each. It does not hold up the heartbeat it came with.
func (h *netmapHolder) checkServices(ctx context.Context, to serviceCheckReporter, asked []control.ServiceCheck) {
	m := h.get()
	if m == nil {
		return
	}
	for _, check := range asked[:min(len(asked), maxServiceChecks)] {
		go func() {
			ctx, cancel := context.WithTimeout(ctx, 2*serviceCheckTime)
			defer cancel()
			answers, known := m.answers(ctx, check.Port)
			if !known {
				return // the control plane says after a while that nothing is known
			}
			if err := to.SendServiceCheck(ctx, control.ServiceCheckResult{ID: check.ID, Answers: answers}); err != nil {
				log.Printf("[SOVEREIGN-NODE] Whether port %d answers could not be reported: %v", check.Port, err)
			}
		}()
	}
}

// answers says whether something takes connections on a port of this node, where its visitors find it. A thing of the home
// network is asked itself, and not woken: that it sleeps is the answer.
func (m *netmapManager) answers(ctx context.Context, port uint16) (answers, known bool) {
	ctx, cancel := context.WithTimeout(ctx, serviceCheckTime)
	defer cancel()
	if share, open, ok := m.lan.on(port); ok {
		if !open {
			return false, true // not a thing this node offers, or something else has its port: nobody gets to it here
		}
		c, err := m.lan.reach(ctx, share)
		if c != nil {
			_ = c.Close()
		}
		return err == nil, true
	}
	if m.dev == nil || m.dev.Mode() != dataplane.ModeTUN {
		return false, false // no program of this computer can be reached through this node
	}
	c, err := (&net.Dialer{}).DialContext(ctx, "tcp", netip.AddrPortFrom(m.dev.LocalAddr(), port).String())
	if err != nil {
		return false, true
	}
	_ = c.Close()
	return true, true
}

// on is the thing that a port of this node is to lead to, and whether it does. The control plane names it, so nothing may
// be dialled for one that is not open: it can be in a network that nobody offered.
func (l *lanShares) on(port uint16) (share control.LANShare, open, ok bool) {
	if l == nil {
		return control.LANShare{}, false, false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	i := slices.IndexFunc(l.wanted, func(s control.LANShare) bool { return s.Port == port })
	if i < 0 {
		return control.LANShare{}, false, false
	}
	return l.wanted[i], l.open[l.wanted[i]] != nil, true
}
