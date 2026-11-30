//go:build windows

package killswitch

import (
	"net/netip"
	"testing"

	"github.com/tailscale/wf"
)

func count(specs []ruleSpec, name string) int {
	n := 0
	for _, s := range specs {
		if s.name == name {
			n++
		}
	}
	return n
}

// The meaning of a plan in WFP terms, with no engine: what is exempt, and that the block is last.
func TestWFPRulesExemptTheServiceLoopbackAndTheTunnelAndBlockTheRest(t *testing.T) {
	specs := wfpRules(Plan{DHCP: true}, "appid", 7, true)
	// One of each per IP version.
	for _, name := range []string{"service", "tunnel interface", "loopback", "block everything else"} {
		if got := count(specs, name); got != 2 {
			t.Errorf("%q: %d rules, want 2 (IPv4 and IPv6)", name, got)
		}
	}
	if count(specs, "dhcp") != 1 || count(specs, "dhcpv6") != 1 {
		t.Error("DHCP is not exempt on both versions")
	}
	for _, s := range specs {
		if s.name == "block everything else" {
			if !s.block || len(s.conds) != 0 || s.weight != weightBlock {
				t.Errorf("the block rule is %+v", s)
			}
			continue
		}
		if s.block || s.weight <= weightBlock {
			t.Errorf("exception %q is not above the block: %+v", s.name, s)
		}
	}
	// The service is matched by its program, nothing broader.
	for _, s := range specs {
		if s.name == "service" && (len(s.conds) != 1 || s.conds[0].Field != wf.FieldALEAppID || s.conds[0].Value != "appid") {
			t.Errorf("the service exception is %+v", s.conds)
		}
	}
	if count(specs, "local network 10.0.0.0/8") != 0 {
		t.Error("the local network is exempt although it was not allowed")
	}
}

func TestWFPRulesLANAndEndpointsOnlyWhenAsked(t *testing.T) {
	ep := netip.MustParseAddrPort("203.0.113.9:443")
	specs := wfpRules(Plan{AllowLAN: true, TCP: []netip.AddrPort{ep}}, "appid", 0, false)
	if count(specs, "tunnel interface") != 0 {
		t.Error("a tunnel exception without a tunnel interface")
	}
	if count(specs, "local network 192.168.0.0/16") != 1 || count(specs, "local network fc00::/7") != 1 {
		t.Error("the local network is not exempt on both versions")
	}
	if count(specs, "endpoint "+ep.String()) != 1 {
		t.Errorf("an IPv4 endpoint is exempt %d times, want once (IPv4 layer only)", count(specs, "endpoint "+ep.String()))
	}
	if count(specs, "dhcp") != 0 {
		t.Error("DHCP is exempt although the plan did not ask")
	}
}

func TestWFPRuleKeysAreDistinct(t *testing.T) {
	seen := map[wf.RuleID]bool{}
	for gen := 0; gen < 2; gen++ {
		for slot := 0; slot < maxSlots; slot++ {
			k := wfpRuleKey(gen, slot)
			if seen[k] {
				t.Fatalf("key repeated: gen %d slot %d", gen, slot)
			}
			seen[k] = true
		}
	}
}
