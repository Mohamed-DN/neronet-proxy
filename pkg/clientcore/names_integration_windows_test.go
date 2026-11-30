//go:build windows

package clientcore

import (
	"net"
	"net/netip"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"golang.zx2c4.com/wireguard/tun"
	"golang.zx2c4.com/wireguard/windows/tunnel/winipcfg"
)

func nrptRules(t *testing.T) string {
	t.Helper()
	out, err := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
		"Get-DnsClientNrptRule | Where-Object { $_.Comment -eq 'NeroNet mesh names' } | ForEach-Object { ($_.Namespace -join ',') + ' -> ' + ($_.NameServers -join ',') }").CombinedOutput()
	if err != nil {
		t.Fatalf("listing NRPT rules: %v: %s", err, out)
	}
	return strings.TrimSpace(string(out))
}

// TestMeshNamesResolveThroughNRPT is the Windows names path on a real machine: a Wintun adapter named nero0,
// the service's resolver on 100.100.100.100, the NRPT rule, and a lookup made with the system's own resolver
// (the one every program uses). It runs only where NERONET_WINDOWS_INTEGRATION is set (disposable CI runner,
// elevated, wintun.dll beside the test).
func TestMeshNamesResolveThroughNRPT(t *testing.T) {
	if os.Getenv("NERONET_WINDOWS_INTEGRATION") != "1" {
		t.Skip("set NERONET_WINDOWS_INTEGRATION=1 on a disposable Windows machine, elevated, with wintun.dll beside the test")
	}
	dev, err := tun.CreateTUN(tunInterface, 1420)
	if err != nil {
		t.Fatal(err)
	}
	defer dev.Close()
	luid := winipcfg.LUID(dev.(*tun.NativeTun).LUID())
	if err := luid.SetIPAddresses([]netip.Prefix{netip.MustParsePrefix("100.64.7.2/10")}); err != nil {
		t.Fatal(err)
	}

	ns := NewHostNameService()
	ns.ClearStale(tunInterface)
	if got := nrptRules(t); got != "" {
		t.Fatalf("a rule of ours is there before the start: %s", got)
	}
	doc, peers := testNetmap()
	doc.Peers[0].AllowedIPs = []string{"100.64.7.9/32"}
	peers[0].AllowedIPs = []string{"100.64.7.9/32"}
	ns.Sink()(doc, peers)
	if err := ns.Start(tunInterface); err != nil {
		t.Fatal(err)
	}
	stopped := false
	defer func() {
		if !stopped {
			ns.Stop()
		}
	}()
	if st := ns.State(); st.Status != NamesOK || st.Method != "nrpt" {
		t.Fatalf("names state %+v", st)
	}
	if got := nrptRules(t); got != ".mesh,.neronet -> 100.100.100.100" {
		t.Fatalf("NRPT rules of ours: %q", got)
	}

	// The system resolver, not the service's socket: this is what a program's lookup does.
	var addrs []string
	for i := 0; i < 20; i++ {
		if addrs, err = net.LookupHost("server.mesh"); err == nil {
			break
		}
		time.Sleep(500 * time.Millisecond)
	}
	if err != nil || len(addrs) != 1 || addrs[0] != "100.64.7.9" {
		t.Fatalf("server.mesh resolved to %v (%v), want 100.64.7.9", addrs, err)
	}
	// A name outside the mesh domains must not be sent to the service.
	if a, err := net.LookupHost("example.org"); err == nil {
		for _, x := range a {
			if x == "100.64.7.9" {
				t.Errorf("a name outside the mesh got a mesh address: %v", a)
			}
		}
	}

	ns.Stop()
	stopped = true
	if got := nrptRules(t); got != "" {
		t.Errorf("our rule is still there after Stop: %s", got)
	}
	time.Sleep(time.Second)
	if a, err := net.LookupHost("server.mesh"); err == nil {
		t.Errorf("server.mesh still resolves after Stop: %v", a)
	}
}
