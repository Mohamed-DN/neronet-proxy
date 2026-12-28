package meshnode

import (
	"log"
	"math"
	"net"
	"net/netip"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/standin"
)

// The ends in a document, the node's side: of a pass (ADR 0090), which is a peer, and of a rule that lets somebody in. The
// control plane takes each away at its end and sends a new document. A node that hears nothing from it does so by itself,
// from the end the document names.

const (
	// PassEndCapability tells the control plane that this node takes a peer away at its ends_at.
	PassEndCapability = "pass-end-v1"
	// RuleEndCapability tells it the same of what carries an until: a rule, and an entry of a home network or a screen.
	RuleEndCapability = "rule-end-v1"
)

// knownTimeGap is how often a node stores the time while it waits for an end.
const knownTimeGap = 10 * time.Minute

// passClock is what a node knows of the time besides its own clock, which may be wrong: a machine without a hardware
// clock starts in the past.
type passClock struct {
	doc *control.NetmapResponse
	// later and state are what narrows the document while a stand-in stands in (standin.go), nil otherwise.
	later *control.NetmapResponse
	state *standin.NodeState
	// ends are the different ends in all of them, in their order. One that cannot be read is the first.
	ends []time.Time
	// at is when the node took the document in, and asleep how long the computer had slept by then.
	at     time.Time
	asleep time.Duration
	// confirmed is the latest time that an earlier run knew: when the control plane last answered, or what it stored
	// since.
	confirmed time.Time
	// noted is when the time was last stored.
	noted time.Time
}

// passClockFor is the clock for a document and the one that narrows it, if any. The one in force is kept: applied again, it
// is no newer. Callers hold applyMu.
func (m *netmapManager) passClockFor(doc, later *control.NetmapResponse) passClock {
	state := m.standIn.notes.State
	if m.passes.doc == doc && m.passes.later == later {
		c := m.passes
		if c.state != state {
			c.state, c.ends = state, endsOf(doc, later, stateRules(state))
		}
		return c
	}
	now := time.Now()
	c := passClock{doc: doc, later: later, state: state, ends: endsOf(doc, later, stateRules(state)), at: now, noted: now, asleep: m.timeAsleep()}
	if m.stored != nil && m.stored.Netmap == doc {
		c.confirmed = time.Unix(max(m.stored.ConfirmedAtUnix, m.stored.KnownAtUnix), 0)
	}
	return c
}

// passTime is this computer's clock, unless that is behind what the control plane's was when it made the document, with
// the time gone by since. Only a clock found wrong this way is set aside for the confirmation, which was made with a
// clock of our own too: one that had been ahead must not end a pass now that it is right. A time that the judge of a
// stand-in vouched for counts always.
func (m *netmapManager) passTime(c passClock) time.Time {
	now := m.standInTime()
	since := time.Since(c.at) + m.timeAsleep() - c.asleep
	told := time.Unix(c.doc.GeneratedAtUnix, 0)
	if c.later != nil {
		told = latest(told, time.Unix(c.later.GeneratedAtUnix, 0))
	}
	told = told.Add(since)
	if !now.Before(told) {
		return now
	}
	return latest(told, c.confirmed.Add(since))
}

// endOf reads an end. One that cannot be read has come.
func endOf(raw string) time.Time {
	end, err := time.Parse(time.RFC3339, raw)
	if err != nil {
		return time.Time{}
	}
	return end
}

func hasEnded(raw string, now time.Time) bool { return raw != "" && !now.Before(endOf(raw)) }

// ruleEnd is the end of what a rule opens. A refusal has none: without it a wider rule could let somebody in.
func ruleEnd(r acl.CompiledFilterRule) string {
	if r.Action != acl.ActionAccept {
		return ""
	}
	return r.Until
}

// endsOf lists what withoutEnded looks at.
func endsOf(docs ...*control.NetmapResponse) []time.Time {
	var ends []time.Time
	for _, doc := range docs {
		if doc != nil {
			ends = appendEnds(ends, doc)
		}
	}
	slices.SortFunc(ends, time.Time.Compare)
	return slices.CompactFunc(ends, time.Time.Equal)
}

func appendEnds(ends []time.Time, doc *control.NetmapResponse) []time.Time {
	add := func(raw string) {
		if raw != "" {
			ends = append(ends, endOf(raw))
		}
	}
	rules := func(p *acl.CompiledPeerPolicy) {
		if p == nil {
			return
		}
		for _, list := range [][]acl.CompiledFilterRule{p.InboundRules, p.OutboundRules} {
			for _, r := range list {
				add(ruleEnd(r))
			}
		}
	}
	homes := func(list []control.LANAccess) {
		for _, a := range list {
			add(a.Until)
		}
	}
	rules(doc.ACL)
	homes(doc.Self.LANAccess)
	for _, p := range doc.Peers {
		add(p.EndsAt)
		rules(p.ACL)
		homes(p.LANAccess)
	}
	for _, n := range doc.Self.LANNetworks {
		for _, c := range n.Clients {
			add(c.Until)
		}
	}
	if s := doc.Self.SharedScreen; s != nil {
		for _, g := range slices.Concat(s.People, s.Devices) {
			add(g.Until)
		}
	}
	return ends
}

// ended is how many ends have come, and how long it is until the next one. For one document the number says which.
func (c passClock) ended(now time.Time) (come int, next time.Duration) {
	come = sort.Search(len(c.ends), func(i int) bool { return now.Before(c.ends[i]) })
	if come == len(c.ends) {
		return come, math.MaxInt64
	}
	return come, c.ends[come].Sub(now)
}

// withoutEnded is the document as if what has ended had never been in it.
func withoutEnded(doc *control.NetmapResponse, now time.Time) *control.NetmapResponse {
	gone := map[string]bool{}
	var addresses []net.IP
	for _, p := range doc.Peers {
		if !hasEnded(p.EndsAt, now) {
			continue
		}
		gone[p.NodeID] = true
		for _, raw := range p.AllowedIPs {
			if own, err := netip.ParsePrefix(strings.TrimSpace(raw)); err == nil && own.IsSingleIP() {
				addresses = append(addresses, own.Addr().AsSlice())
			}
		}
	}
	rules := func(policy *acl.CompiledPeerPolicy, over func(acl.CompiledFilterRule) bool) *acl.CompiledPeerPolicy {
		if policy == nil {
			return nil
		}
		out := *policy
		out.InboundRules = slices.DeleteFunc(slices.Clone(policy.InboundRules), over)
		out.OutboundRules = slices.DeleteFunc(slices.Clone(policy.OutboundRules), over)
		return &out
	}
	ruleOver := func(r acl.CompiledFilterRule) bool { return hasEnded(ruleEnd(r), now) }
	homes := func(list []control.LANAccess) []control.LANAccess {
		return slices.DeleteFunc(slices.Clone(list), func(a control.LANAccess) bool { return hasEnded(a.Until, now) })
	}

	out := *doc
	// What this node itself opened to a peer that is gone: its door and the things of its home close their connections by
	// this policy. What it refuses them stays, or a wider rule could let them in.
	out.ACL = rules(doc.ACL, func(r acl.CompiledFilterRule) bool {
		return ruleOver(r) || r.Action == acl.ActionAccept && slices.ContainsFunc(addresses, r.AllowedPeerVIP.Equal)
	})
	out.Peers = slices.DeleteFunc(slices.Clone(doc.Peers), func(p control.NetmapPeer) bool { return gone[p.NodeID] })
	for i, p := range out.Peers {
		out.Peers[i].ACL, out.Peers[i].LANAccess = rules(p.ACL, ruleOver), homes(p.LANAccess)
	}
	out.Identities = slices.DeleteFunc(slices.Clone(doc.Identities), func(i control.NetmapIdentity) bool { return gone[i.NodeID] })
	out.ExitClients = slices.DeleteFunc(slices.Clone(doc.ExitClients), func(c control.ExitClient) bool { return gone[c.NodeID] })
	out.Self.LANAccess = homes(doc.Self.LANAccess)
	out.Self.LANNetworks = slices.Clone(doc.Self.LANNetworks)
	for i, n := range out.Self.LANNetworks {
		out.Self.LANNetworks[i].Clients = slices.DeleteFunc(slices.Clone(n.Clients), func(l control.LANClient) bool {
			return gone[l.NodeID] || hasEnded(l.Until, now)
		})
	}
	if s := doc.Self.SharedScreen; s != nil {
		over := func(g control.ScreenGuest) bool { return hasEnded(g.Until, now) }
		screen := *s
		screen.People = slices.DeleteFunc(slices.Clone(s.People), over)
		screen.Devices = slices.DeleteFunc(slices.Clone(s.Devices), over)
		out.Self.SharedScreen = &screen
	}
	return &out
}

// EnforceEnds applies the document in force again when more or fewer of its ends have come than when it was applied: one
// has come since, or the clock was put right. It returns how long it is until the next end.
func (m *netmapManager) EnforceEnds() time.Duration {
	m.applyMu.Lock()
	defer m.applyMu.Unlock()

	if m.passes.doc == nil || m.FailedClosed() {
		return math.MaxInt64
	}
	now := m.passTime(m.passes)
	m.judgeLinks(now)
	m.entrance.settle()
	ended, next := m.passes.ended(now)
	if ended != m.ended {
		if err := m.install(m.judged(m.passes, now), m.revokedKeys()); err != nil {
			log.Printf("[SOVEREIGN-NODE] Could not take away what has ended, retrying at the next check: %v", err)
			return next
		}
		m.ended = ended
		log.Printf("[SOVEREIGN-NODE] By the clock of this node, %d of the %d ends in the netmap have come", ended, len(m.passes.ends))
	}
	if next != math.MaxInt64 {
		m.noteTime(now)
	}
	return next
}

// noteTime stores the time now and then. A computer whose clock starts in the past at every restart would otherwise begin
// again each time from when the document was made, and an end would never come.
func (m *netmapManager) noteTime(now time.Time) {
	if m.stored == nil || m.stored.Netmap != m.passes.doc || time.Since(m.passes.noted) < knownTimeGap {
		return
	}
	m.passes.noted = time.Now()
	next := *m.stored
	next.KnownAtUnix = now.Unix()
	m.persist(next)
}
