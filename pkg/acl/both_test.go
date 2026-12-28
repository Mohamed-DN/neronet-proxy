package acl

import (
	"math/rand/v2"
	"net"
	"slices"
	"testing"
	"time"
)

func aRule(peer string, proto Protocol, action Action, ports ...uint16) CompiledFilterRule {
	r := CompiledFilterRule{AllowedPeerVIP: net.ParseIP(peer), Protocol: proto, Action: action}
	for i := 0; i+1 < len(ports); i += 2 {
		r.PortRanges = append(r.PortRanges, PortRange{Start: ports[i], End: ports[i+1]})
	}
	return r
}

func inboundOnly(rules ...CompiledFilterRule) *CompiledPeerPolicy {
	return &CompiledPeerPolicy{NodeID: "n", OverlayIPv4: net.ParseIP("100.64.0.1"), InboundRules: rules, Epoch: 3}
}

func (p *CompiledPeerPolicy) lets(peer string, proto Protocol, port uint16) bool {
	return p != nil && firstMatch(p.InboundRules, net.ParseIP(peer), proto, port) == ActionAccept
}

func TestBothAcceptsOnlyWhatEachAccepts(t *testing.T) {
	const peer, other = "100.64.0.2", "100.64.0.3"
	all := aRule(peer, ProtocolALL, ActionAccept, 0, 65535)
	drop := aRule(peer, ProtocolTCP, ActionDrop, 22, 22)
	https := aRule(peer, ProtocolTCP, ActionAccept, 443, 443)
	for name, c := range map[string]struct{ a, b *CompiledPeerPolicy }{
		"a wider rule":        {inboundOnly(https), inboundOnly(all)},
		"a removed DROP":      {inboundOnly(drop, all), inboundOnly(all)},
		"a DROP put later":    {inboundOnly(drop, all), inboundOnly(all, drop)},
		"a rule for others":   {inboundOnly(https), inboundOnly(aRule(other, ProtocolALL, ActionAccept, 0, 65535))},
		"no rule in one":      {inboundOnly(all), inboundOnly()},
		"no policy in one":    {inboundOnly(all), nil},
		"no policy in either": {nil, nil},
	} {
		for _, joined := range []*CompiledPeerPolicy{Both(c.a, c.b), Both(c.b, c.a)} {
			for _, at := range []string{peer, other} {
				for _, proto := range []Protocol{ProtocolTCP, ProtocolUDP, ProtocolICMP} {
					for _, port := range []uint16{0, 21, 22, 23, 443, 65535} {
						want := c.a.lets(at, proto, port) && c.b.lets(at, proto, port)
						if got := joined.lets(at, proto, port); got != want {
							t.Errorf("%s: %s %s %d: %v, want %v", name, at, proto, port, got, want)
						}
					}
				}
			}
		}
	}
	// In 4-in-6 form or not, it is one address.
	four := all
	four.AllowedPeerVIP = net.ParseIP(peer).To4()
	if !Both(inboundOnly(four), inboundOnly(https)).lets(peer, ProtocolTCP, 443) {
		t.Error("one address in two forms was taken for two")
	}
	directional := https
	directional.IsDirectional = true
	if got := Both(inboundOnly(all), inboundOnly(directional)); !got.InboundRules[0].IsDirectional {
		t.Error("a rule for one direction became one for both")
	}
	if a := inboundOnly(all); Both(a, inboundOnly(https)).Epoch != a.Epoch || len(a.InboundRules) != 1 {
		t.Error("joining changed what is not a rule, or the policy it was given")
	}
}

func TestTheEarlierEndHolds(t *testing.T) {
	early, late := "2026-12-27T20:00:00Z", "2026-12-27T21:00:00+00:00"
	for _, c := range [][3]string{{"", "", ""}, {early, "", early}, {early, late, early}, {"soon", early, "soon"},
		{"2026-12-27T21:30:00+02:00", early, "2026-12-27T21:30:00+02:00"}} {
		if x, y := EarlierEnd(c[0], c[1]), EarlierEnd(c[1], c[0]); x != c[2] || y != c[2] {
			t.Errorf("of %q and %q: %q and %q", c[0], c[1], x, y)
		}
	}
}

// Random policies: joining them is the same as asking each, now and, joined again, after each end. The one that was joined
// before an end never accepts more than the two do.
func TestBothIsAskingEach(t *testing.T) {
	seed := uint64(time.Now().UnixNano())
	t.Logf("seed %d", seed)
	rng := rand.New(rand.NewPCG(seed, 1))
	start := time.Date(2026, 12, 27, 20, 0, 0, 0, time.UTC)
	peers := []string{"100.64.0.2", "100.64.0.3"}
	protos := []Protocol{ProtocolTCP, ProtocolUDP, ProtocolICMP, ProtocolALL}
	const ports = 12
	random := func() *CompiledPeerPolicy {
		var rules []CompiledFilterRule
		for range rng.IntN(8) {
			r := aRule(peers[rng.IntN(2)], protos[rng.IntN(4)], []Action{ActionAccept, ActionAccept, ActionDrop}[rng.IntN(3)])
			for range 1 + rng.IntN(3) {
				a := uint16(rng.IntN(ports))
				r.PortRanges = append(r.PortRanges, PortRange{Start: a, End: a + uint16(rng.IntN(5))})
			}
			if rng.IntN(3) == 0 {
				r.Until = start.Add(time.Duration(1+rng.IntN(3)) * time.Hour).Format(time.RFC3339)
			}
			rules = append(rules, r)
		}
		return inboundOnly(rules...)
	}
	at := func(p *CompiledPeerPolicy, now time.Time) *CompiledPeerPolicy {
		return inboundOnly(slices.DeleteFunc(slices.Clone(p.InboundRules), func(r CompiledFilterRule) bool {
			end, err := time.Parse(time.RFC3339, r.Until)
			return r.Action == ActionAccept && r.Until != "" && (err != nil || !now.Before(end))
		})...)
	}
	accepted := 0
	for round := range 4000 {
		a, b := random(), random()
		if rng.IntN(3) == 0 { // the usual case: one is the other with a change
			b = inboundOnly(slices.Clone(a.InboundRules)...)
			if n := len(b.InboundRules); n > 0 {
				i := rng.IntN(n)
				b.InboundRules = slices.Delete(b.InboundRules, i, i+1)
			}
		}
		before := Both(a, b)
		for hour := range 4 {
			now := start.Add(time.Duration(hour) * time.Hour)
			nowA, nowB := at(a, now), at(b, now)
			again, old := Both(nowA, nowB), at(before, now)
			for _, peer := range peers {
				for _, proto := range protos[:3] {
					for port := range uint16(ports + 5) {
						want := nowA.lets(peer, proto, port) && nowB.lets(peer, proto, port)
						if want {
							accepted++
						}
						if got := again.lets(peer, proto, port); got != want {
							t.Fatalf("round %d, hour %d, %s %s %d: %v, want %v\n%+v\n%+v", round, hour, peer, proto, port, got, want, a.InboundRules, b.InboundRules)
						}
						if old.lets(peer, proto, port) && !want {
							t.Fatalf("round %d, hour %d, %s %s %d: open after an end\n%+v\n%+v", round, hour, peer, proto, port, a.InboundRules, b.InboundRules)
						}
					}
				}
			}
		}
	}
	if accepted < 1000 {
		t.Fatalf("only %d packets were accepted: this proves little", accepted)
	}
}
