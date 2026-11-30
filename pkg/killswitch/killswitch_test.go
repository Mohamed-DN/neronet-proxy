package killswitch

import (
	"errors"
	"net/netip"
	"strings"
	"testing"
)

func mk(n uint32) *uint32 { return &n }

func TestRulesetDropsEverythingExceptWhatIsListed(t *testing.T) {
	got, err := Ruleset(Plan{
		Table: "neronet-app", Iface: "nero0", Mark: mk(0x4e45), DHCP: true,
		UDP: []netip.AddrPort{netip.MustParseAddrPort("192.0.2.9:51820")},
		TCP: []netip.AddrPort{netip.MustParseAddrPort("[2001:db8::7]:443")},
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range []string{
		"table inet neronet-app {",
		"type filter hook output priority filter; policy drop;",
		`oifname "lo" accept`,
		`oifname "nero0" accept`,
		"meta mark 0x4e45 accept",
		"meta l4proto tcp reject with tcp reset",
		"reject with icmpx type admin-prohibited",
		"udp sport 68 udp dport 67 accept",
		"udp sport 546 udp dport 547 accept",
		"ip daddr 192.0.2.9 udp dport 51820 accept",
		"ip6 daddr 2001:db8::7 tcp dport 443 accept",
	} {
		if !strings.Contains(got, line) {
			t.Errorf("lacks %q:\n%s", line, got)
		}
	}
	for _, not := range []string{"192.168.0.0/16", "input", "forward"} {
		if strings.Contains(got, not) {
			t.Errorf("has %q although it was not asked for:\n%s", not, got)
		}
	}
}

func TestRulesetOpensTheLocalNetworkOnlyWhenAsked(t *testing.T) {
	got, _ := Ruleset(Plan{Table: "t", Iface: "nero0", AllowLAN: true})
	for _, want := range []string{"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "fc00::/7", "fe80::/10"} {
		if !strings.Contains(got, want) {
			t.Errorf("AllowLAN lacks %s:\n%s", want, got)
		}
	}
	if strings.Contains(got, "meta mark") || strings.Contains(got, "sport 68") {
		t.Errorf("an exception nobody asked for:\n%s", got)
	}
}

func TestRulesetRefusesNamesThatCouldInjectNftSyntax(t *testing.T) {
	if _, err := Ruleset(Plan{Table: "t", Iface: `x" accept; drop`}); err == nil {
		t.Error("bad interface name accepted")
	}
	if _, err := Ruleset(Plan{Table: "t; flush ruleset", Iface: "nero0"}); err == nil {
		t.Error("bad table name accepted")
	}
}

type fakeNft struct {
	present   bool
	calls     []string
	stdin     []string
	failApply bool
}

func (f *fakeNft) run(stdin, name string, args ...string) error {
	call := name + " " + strings.Join(args, " ")
	f.calls = append(f.calls, call)
	f.stdin = append(f.stdin, stdin)
	switch {
	case strings.HasPrefix(call, "nft list table"):
		if !f.present {
			return errors.New("no such table")
		}
	case strings.HasPrefix(call, "nft -f -"):
		if f.failApply {
			return errors.New("syntax")
		}
		f.present = true
	case strings.HasPrefix(call, "nft delete table"):
		f.present = false
	}
	return nil
}

func TestArmReplacesAnOldTableAndDisarmRemovesItAndIsIdempotent(t *testing.T) {
	f := &fakeNft{present: true}
	sw := &Switch{Run: f.run}
	if err := sw.Arm(Plan{Table: "neronet-app", Iface: "nero0"}); err != nil {
		t.Fatal(err)
	}
	if !sw.Armed("neronet-app") || !f.present {
		t.Fatal("not armed")
	}
	// The old table goes in the same nft transaction that loads the new one: a separate delete would leave
	// the machine without a kill switch between the two commands (the wss scenario's watch counted one packet
	// leave at a restart under lockdown).
	for _, c := range f.calls {
		if strings.HasPrefix(c, "nft delete") {
			t.Errorf("the old table was deleted in a command of its own, leaving a gap: %q", f.calls)
		}
	}
	replaced := false
	for _, in := range f.stdin {
		add := strings.Index(in, "add table inet neronet-app\n")
		del := strings.Index(in, "delete table inet neronet-app\n")
		def := strings.Index(in, "table inet neronet-app {")
		replaced = replaced || (add >= 0 && del > add && def > del)
	}
	if !replaced {
		t.Errorf("an old table was stacked on, not replaced in one transaction: %q", f.stdin)
	}
	if err := sw.Disarm("neronet-app"); err != nil || f.present {
		t.Fatalf("%v present=%v", err, f.present)
	}
	f.calls = nil
	if err := sw.Disarm("neronet-app"); err != nil {
		t.Fatal(err)
	}
	for _, c := range f.calls {
		if strings.HasPrefix(c, "nft delete") {
			t.Errorf("deleted a table that is not there: %q", f.calls)
		}
	}
}

func TestAFailedArmLeavesNoHalfTableAndSaysSo(t *testing.T) {
	f := &fakeNft{failApply: true}
	err := (&Switch{Run: f.run}).Arm(Plan{Table: "neronet-app", Iface: "nero0"})
	if err == nil || f.present {
		t.Errorf("err=%v present=%v", err, f.present)
	}
}
