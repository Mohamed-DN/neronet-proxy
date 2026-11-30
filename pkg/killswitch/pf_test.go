package killswitch

import (
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func pfPlan() Plan {
	return Plan{Table: "neronet-app", Iface: "utun233", DHCP: true, Group: ServiceGroup}
}

func TestPFRulesetPassesOnlyWhatTheKillSwitchPromises(t *testing.T) {
	rules, err := PFRuleset(pfPlan())
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(rules), "\n")
	if last := lines[len(lines)-1]; last != "block return out quick all" {
		t.Errorf("the last rule is %q: whatever is not passed must be refused", last)
	}
	for _, want := range []string{
		"pass out quick on lo0 all",
		"pass out quick on utun233 all",
		"pass out quick proto { tcp, udp } from any to any group _neronetapp",
		"pass out quick inet proto udp from any port 68 to any port 67",
		"pass out quick inet6 proto udp from any port 546 to any port 547",
	} {
		if !strings.Contains(rules, want+" no state\n") {
			t.Errorf("the ruleset lacks %q:\n%s", want, rules)
		}
	}
	for _, l := range lines[:len(lines)-1] {
		if !strings.HasPrefix(l, "pass out quick ") || !strings.HasSuffix(l, " no state") {
			t.Errorf("rule %q is not a quick output pass: an input rule or a rule without quick would change what the last line promises", l)
		}
	}
	if strings.Contains(rules, "192.168.0.0/16") || strings.Contains(rules, "fe80") {
		t.Errorf("the local network is open although the plan does not allow it:\n%s", rules)
	}
}

func TestPFRulesetAllowsTheLocalNetworkAndEndpointsOnlyWhenAsked(t *testing.T) {
	p := pfPlan()
	p.DHCP = false
	p.AllowLAN = true
	p.UDP = []netip.AddrPort{netip.MustParseAddrPort("192.0.2.7:51820")}
	p.TCP = []netip.AddrPort{netip.MustParseAddrPort("[2001:db8::1]:443")}
	rules, err := PFRuleset(p)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"pass out quick inet from any to { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16 }",
		"pass out quick inet6 from any to { fc00::/7, fe80::/10 }",
		"pass out quick inet proto udp from any to 192.0.2.7 port 51820",
		"pass out quick inet6 proto tcp from any to 2001:db8::1 port 443",
	} {
		if !strings.Contains(rules, want+" no state\n") {
			t.Errorf("the ruleset lacks %q:\n%s", want, rules)
		}
	}
	if strings.Contains(rules, "port 68") {
		t.Error("DHCP is open although the plan does not ask for it")
	}
}

func TestPFRulesetRefusesNamesThatCouldBecomeRules(t *testing.T) {
	for _, mod := range []func(*Plan){
		func(p *Plan) { p.Iface = "utun0 all\npass out all" },
		func(p *Plan) { p.Table = "x y" },
		func(p *Plan) { p.Group = "" },
		func(p *Plan) { p.Group = "a b" },
		func(p *Plan) { p.Group = "g\npass out quick all" },
	} {
		p := pfPlan()
		mod(&p)
		if r, err := PFRuleset(p); err == nil {
			t.Errorf("accepted %+v:\n%s", p, r)
		}
	}
}

// fakePF records the commands and answers like pfctl does.
type fakePF struct {
	calls   []string
	stdin   map[string]string
	main    string
	enabled bool
	anchor  string
	nextTok string
	failOn  string
}

func (f *fakePF) run(stdin, name string, args ...string) (string, error) {
	call := name + " " + strings.Join(args, " ")
	f.calls = append(f.calls, call)
	if f.stdin == nil {
		f.stdin = map[string]string{}
	}
	if stdin != "" {
		f.stdin[call] = stdin
	}
	if f.failOn != "" && strings.Contains(call, f.failOn) {
		return "boom", os.ErrInvalid
	}
	switch {
	case strings.HasSuffix(call, " -sr") && !strings.Contains(call, " -a "):
		return f.main, nil
	case strings.Contains(call, " -a ") && strings.HasSuffix(call, " -sr"):
		return f.anchor, nil
	case strings.Contains(call, " -f -"):
		f.anchor = stdin
	case strings.Contains(call, " -F all"):
		f.anchor = ""
	case strings.HasSuffix(call, " -si"):
		if f.enabled {
			return "Status: Enabled for 0 days 00:00:01\n", nil
		}
		return "Status: Disabled\n", nil
	case strings.HasSuffix(call, " -E"):
		f.enabled = true
		return "pf enabled\nToken : " + f.nextTok + "\n", nil
	case strings.Contains(call, " -X "):
		f.enabled = false
	}
	return "", nil
}

func newFakePF(t *testing.T) (*PF, *fakePF) {
	f := &fakePF{main: "scrub-anchor \"com.apple/*\" all fragment reassemble\nanchor \"com.apple/*\" all\n", nextTok: "424242"}
	return &PF{Run: f.run, TokenFile: filepath.Join(t.TempDir(), "state", "pf-token")}, f
}

func TestPFArmLoadsTheAnchorTakesOneReferenceAndDisarmGivesItBack(t *testing.T) {
	pf, f := newFakePF(t)
	if pf.Armed("neronet-app") {
		t.Fatal("armed before Arm")
	}
	if err := pf.Arm(pfPlan()); err != nil {
		t.Fatal(err)
	}
	if !pf.Armed("neronet-app") {
		t.Error("not armed after Arm")
	}
	if got := f.stdin["/sbin/pfctl -a com.apple/100.neronet-app -f -"]; !strings.Contains(got, "block return out quick all") {
		t.Errorf("the anchor was not loaded with the ruleset: %q", got)
	}
	if b, _ := os.ReadFile(pf.TokenFile); strings.TrimSpace(string(b)) != "424242" {
		t.Errorf("the token file holds %q", b)
	}
	// Arming again (a changed plan) replaces the rules and does not take a second reference.
	f.nextTok = "999"
	p := pfPlan()
	p.AllowLAN = true
	if err := pf.Arm(p); err != nil {
		t.Fatal(err)
	}
	if n := strings.Count(strings.Join(f.calls, "\n"), "pfctl -E"); n != 1 {
		t.Errorf("pf was switched on %d times", n)
	}
	if err := pf.Disarm("neronet-app"); err != nil {
		t.Fatal(err)
	}
	if pf.Armed("neronet-app") || f.enabled || f.anchor != "" {
		t.Errorf("not restored: enabled=%v anchor=%q", f.enabled, f.anchor)
	}
	if _, err := os.Stat(pf.TokenFile); !os.IsNotExist(err) {
		t.Error("the token file is still there")
	}
	if !strings.Contains(strings.Join(f.calls, "\n"), "/sbin/pfctl -X 424242") {
		t.Error("the reference was not given back with its token")
	}
}

func TestPFDisarmWithNothingArmedIsNotAnError(t *testing.T) {
	pf, _ := newFakePF(t)
	if err := pf.Disarm("neronet-app"); err != nil {
		t.Error(err)
	}
}

func TestPFReleasesATokenOfAKilledService(t *testing.T) {
	pf, f := newFakePF(t)
	if err := os.MkdirAll(filepath.Dir(pf.TokenFile), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pf.TokenFile, []byte("777\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := pf.Disarm("neronet-app"); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(strings.Join(f.calls, "\n"), "/sbin/pfctl -X 777") {
		t.Errorf("the old token was not released: %v", f.calls)
	}
	if _, err := os.Stat(pf.TokenFile); !os.IsNotExist(err) {
		t.Error("the token file is still there")
	}
}

func TestPFRefusesWhenTheMainRulesetDoesNotReachOurAnchor(t *testing.T) {
	pf, f := newFakePF(t)
	f.main = "block drop all\n"
	err := pf.Arm(pfPlan())
	if err == nil || !strings.Contains(err.Error(), "com.apple/*") {
		t.Fatalf("armed on a ruleset that would ignore the anchor: %v", err)
	}
	if strings.Contains(strings.Join(f.calls, "\n"), "-f -") || strings.Contains(strings.Join(f.calls, "\n"), "pfctl -E") {
		t.Errorf("something was loaded or switched on: %v", f.calls)
	}
}

func TestPFFailureToSwitchOnLeavesNothingLoaded(t *testing.T) {
	pf, f := newFakePF(t)
	f.failOn = " -E"
	if err := pf.Arm(pfPlan()); err == nil {
		t.Fatal("Arm succeeded although pf could not be switched on")
	}
	if f.anchor != "" {
		t.Errorf("rules were left in the anchor: %q", f.anchor)
	}
	if _, err := os.Stat(pf.TokenFile); !os.IsNotExist(err) {
		t.Error("a token file was left")
	}
}
