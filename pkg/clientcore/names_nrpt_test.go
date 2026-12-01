package clientcore

import (
	"strings"
	"testing"
)

func windowsHost(r *recordedRunner) *osNames {
	h := hostWith(r)
	h.windows = true
	return h
}

func TestWindowsNamesAreAnNRPTRuleForTheMeshDomainsOnly(t *testing.T) {
	r := &recordedRunner{}
	st := windowsHost(r).apply("nero0", "100.100.100.100", []string{"mesh", "neronet"})
	if st.Status != NamesOK || st.Method != "nrpt" {
		t.Fatalf("%+v", st)
	}
	if len(r.calls) != 1 || !strings.HasPrefix(r.calls[0], "powershell.exe -NoProfile -NonInteractive") {
		t.Fatalf("calls %q", r.calls)
	}
	c := r.calls[0]
	for _, want := range []string{
		"Add-DnsClientNrptRule -Namespace '.mesh','.neronet' -NameServers '100.100.100.100' -Comment 'NeroNet mesh names'",
		// the old rule of ours is replaced first, found by its comment
		"Where-Object { $_.Comment -eq 'NeroNet mesh names' }",
	} {
		if !strings.Contains(c, want) {
			t.Errorf("missing %q in %s", want, c)
		}
	}
	if strings.Contains(c, "'.'") || strings.Contains(c, "-Namespace '.'") {
		t.Errorf("a rule for every name would capture the whole system's resolution: %s", c)
	}
	if i, j := strings.Index(c, "Remove-DnsClientNrptRule"), strings.Index(c, "Add-DnsClientNrptRule"); i < 0 || j < i {
		t.Errorf("the old rule must be removed before the new one is added: %s", c)
	}
}

func TestWindowsNamesRefuseADomainThatIsNotAPlainName(t *testing.T) {
	for _, bad := range []string{"mesh'; Remove-Item C:\\ -Recurse; '", "a b", "-x", "x-", "..", "mesh$(whoami)", "mesh\nnet", "", "a.b.c.d.e.f"} {
		if bad == "" {
			continue
		}
		r := &recordedRunner{}
		st := windowsHost(r).apply("nero0", "100.100.100.100", []string{"mesh", bad})
		if st.Status != NamesNotSetUp {
			t.Errorf("%q accepted: %+v", bad, st)
		}
		if len(r.calls) != 0 {
			t.Errorf("%q: something was run: %q", bad, r.calls)
		}
	}
}

func TestWindowsNamesRemoveOnlyOurRule(t *testing.T) {
	r := &recordedRunner{}
	if err := windowsHost(r).remove("nero0"); err != nil {
		t.Fatal(err)
	}
	if len(r.calls) != 1 || !strings.Contains(r.calls[0], "Where-Object { $_.Comment -eq 'NeroNet mesh names' }") || strings.Contains(r.calls[0], "Add-DnsClientNrptRule") {
		t.Fatalf("calls %q", r.calls)
	}
}

func TestWindowsFullTunnelNamesAreOneCatchAllRuleOfOurs(t *testing.T) {
	r := &recordedRunner{}
	st := windowsHost(r).applyFull("nero0", "100.100.100.100")
	if st.Status != NamesOK || st.Method != "nrpt" || len(r.calls) != 1 {
		t.Fatalf("%+v %q", st, r.calls)
	}
	c := r.calls[0]
	for _, want := range []string{
		"Add-DnsClientNrptRule -Namespace '.' -NameServers '100.100.100.100' -Comment 'NeroNet mesh names'",
		"Where-Object { $_.Comment -eq 'NeroNet mesh names' }",
	} {
		if !strings.Contains(c, want) {
			t.Errorf("missing %q in %s", want, c)
		}
	}
	if i, j := strings.Index(c, "Remove-DnsClientNrptRule"), strings.Index(c, "Add-DnsClientNrptRule"); i < 0 || j < i {
		t.Errorf("the old rule must be removed before the new one is added: %s", c)
	}
	// Only the resolver address of the mesh is let into the script.
	r2 := &recordedRunner{}
	if st := windowsHost(r2).applyFull("nero0", "1.2.3.4'; calc; '"); st.Status != NamesNotSetUp || len(r2.calls) != 0 {
		t.Errorf("an address with a quote was used: %+v %q", st, r2.calls)
	}
}

func TestWindowsResolverAddressIsAddedWithoutBeingASource(t *testing.T) {
	r := &recordedRunner{}
	h := windowsHost(r)
	if err := h.addResolverAddr("nero0"); err != nil {
		t.Fatal(err)
	}
	want := "netsh interface ipv4 add address name=nero0 address=100.100.100.100 mask=255.255.255.255 skipassource=true store=active"
	if len(r.calls) != 1 || r.calls[0] != want {
		t.Fatalf("calls %q", r.calls)
	}
	if err := h.addResolverAddr("nero0 & calc"); err == nil {
		t.Fatal("an interface name with a shell metacharacter was used")
	}
}
