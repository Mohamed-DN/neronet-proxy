package acl

import (
	"net/netip"
	"reflect"
	"time"
)

// Both joins two policies of one node into one that accepts exactly what each of them accepts. Everything that is not a
// rule is a's. No policy is default deny, and so is joining with none.
//
// Where a rule of either ends, the joined one ends with it. What a later rule would then decide is sure only once the two
// are joined again without what has ended: until then the result may accept less than both, never more.
func Both(a, b *CompiledPeerPolicy) *CompiledPeerPolicy {
	if a == nil || b == nil {
		return nil
	}
	out := *a
	out.InboundRules = bothRules(a.InboundRules, b.InboundRules)
	out.OutboundRules = bothRules(a.OutboundRules, b.OutboundRules)
	return &out
}

// bothRules pairs every rule of a with every rule of b, in the order of a and then of b. The first pair that covers a
// packet is then the pair of the first rule of each that covers it. Where only one of the two lists covers it there is no
// pair, and default deny holds.
func bothRules(a, b []CompiledFilterRule) []CompiledFilterRule {
	if reflect.DeepEqual(a, b) {
		return a
	}
	out := make([]CompiledFilterRule, 0, len(a))
	ofA, ofB := rulesByPeer(a), rulesByPeer(b)
	done := map[netip.Addr]bool{}
	for _, r := range a {
		peer := addrOf(r.AllowedPeerVIP)
		if done[peer] || !peer.IsValid() {
			continue
		}
		done[peer] = true
		if reflect.DeepEqual(ofA[peer], ofB[peer]) {
			out = append(out, ofA[peer]...)
			continue
		}
		for _, x := range ofA[peer] {
			for _, y := range ofB[peer] {
				if both, some := bothOf(x, y); some {
					out = append(out, both)
				}
			}
		}
	}
	return out
}

// bothOf is the rule for what x and y both cover, if there is anything.
func bothOf(x, y CompiledFilterRule) (CompiledFilterRule, bool) {
	out := x
	switch {
	case x.Protocol == ProtocolALL:
		out.Protocol = y.Protocol
	case y.Protocol != ProtocolALL && x.Protocol != y.Protocol:
		return out, false
	}
	out.PortRanges = nil
	for _, p := range x.PortRanges {
		for _, q := range y.PortRanges {
			if start, end := max(p.Start, q.Start), min(p.End, q.End); start <= end {
				out.PortRanges = append(out.PortRanges, PortRange{Start: start, End: end})
			}
		}
	}
	out.IsDirectional = x.IsDirectional || y.IsDirectional
	if x.Action == ActionAccept && y.Action == ActionAccept {
		out.Until = EarlierEnd(x.Until, y.Until)
	} else {
		out.Action, out.Until = ActionDrop, ""
	}
	return out, len(out.PortRanges) > 0
}

// EarlierEnd is the end that comes first. One that cannot be read counts as come.
func EarlierEnd(a, b string) string {
	if a == "" {
		return b
	}
	if b == "" {
		return a
	}
	x, err := time.Parse(time.RFC3339, a)
	if err != nil {
		return a
	}
	if y, err := time.Parse(time.RFC3339, b); err != nil || y.Before(x) {
		return b
	}
	return a
}
