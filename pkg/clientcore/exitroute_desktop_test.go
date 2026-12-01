package clientcore

import (
	"errors"
	"strings"
	"testing"

	"github.com/sovereign/proxy/v4/pkg/sockmark"
)

func fixedPhysical(idx uint32, err error) func(string) (uint32, error) {
	return func(string) (uint32, error) { return idx, err }
}

func newDesktopForTest(goos string, r *recordedRunner, physical func(string) (uint32, error)) *desktopExitRoutes {
	x := newDesktopExitRoutes(goos, "nero0", r.run, physical)
	x.watch = 0
	x.dns = nil
	x.scoped = func() (string, string, error) { return "en0", "192.0.2.1", nil }
	return x
}

func TestWindowsExitRoutesAreTwoHalvesOfTheAddressSpaceOnTheAdapter(t *testing.T) {
	r := &recordedRunner{}
	x := newDesktopForTest("windows", r, fixedPhysical(7, nil))
	if err := x.Install(); err != nil {
		t.Fatal(err)
	}
	defer sockmark.SetBoundInterface(0)
	want := []string{
		"netsh interface ipv4 add route prefix=0.0.0.0/1 interface=nero0 nexthop=0.0.0.0 metric=1 store=active",
		"netsh interface ipv4 add route prefix=128.0.0.0/1 interface=nero0 nexthop=0.0.0.0 metric=1 store=active",
		"netsh interface ipv6 add route prefix=::/1 interface=nero0 nexthop=:: metric=1 store=active",
		"netsh interface ipv6 add route prefix=8000::/1 interface=nero0 nexthop=:: metric=1 store=active",
	}
	if strings.Join(r.calls, "|") != strings.Join(want, "|") {
		t.Errorf("calls:\n%s", strings.Join(r.calls, "\n"))
	}
	for _, c := range r.calls {
		if strings.Contains(c, "prefix=0.0.0.0/0") || strings.Contains(c, "prefix=::/0") {
			t.Errorf("the default route must not be touched: %q", c)
		}
	}
	if sockmark.BoundInterface() != 7 {
		t.Errorf("the service's sockets are not tied to the real interface: %d", sockmark.BoundInterface())
	}
}

func TestMacExitRoutesAreTwoHalvesOfTheAddressSpaceOnTheUtun(t *testing.T) {
	r := &recordedRunner{}
	x := newDesktopForTest("darwin", r, fixedPhysical(4, nil))
	if err := x.Install(); err != nil {
		t.Fatal(err)
	}
	defer sockmark.SetBoundInterface(0)
	want := []string{
		"/sbin/route -n add -ifscope en0 default 192.0.2.1",
		"/sbin/route -n add -net 0.0.0.0/1 -interface nero0",
		"/sbin/route -n add -net 128.0.0.0/1 -interface nero0",
		"/sbin/route -n add -inet6 -net ::/1 -interface nero0",
		"/sbin/route -n add -inet6 -net 8000::/1 -interface nero0",
	}
	if strings.Join(r.calls, "|") != strings.Join(want, "|") {
		t.Errorf("calls:\n%s", strings.Join(r.calls, "\n"))
	}
}

func TestDesktopExitRoutesTieTheSocketsBeforeAnyRouteGoesIn(t *testing.T) {
	r := &recordedRunner{}
	x := newDesktopForTest("windows", r, func(string) (uint32, error) {
		if len(r.calls) != 0 {
			t.Error("the real interface was looked up after a route was added")
		}
		return 9, nil
	})
	if err := x.Install(); err != nil {
		t.Fatal(err)
	}
	defer sockmark.SetBoundInterface(0)
}

func TestDesktopExitRoutesWithNoRealInterfaceAddNothing(t *testing.T) {
	r := &recordedRunner{}
	x := newDesktopForTest("darwin", r, fixedPhysical(0, errors.New("no interface")))
	err := x.Install()
	if err == nil || !strings.Contains(err.Error(), "no real network interface") {
		t.Fatalf("got %v", err)
	}
	if len(r.calls) != 0 || sockmark.BoundInterface() != 0 {
		t.Errorf("something was done: %q, bound %d", r.calls, sockmark.BoundInterface())
	}
}

func TestDesktopExitRoutesThatFailHalfWayAreTakenBackAndTheSocketsUntied(t *testing.T) {
	r := &recordedRunner{fail: map[string]error{"netsh interface ipv6 add route": errors.New("boom")}}
	x := newDesktopForTest("windows", r, fixedPhysical(7, nil))
	err := x.Install()
	if err == nil || !strings.Contains(err.Error(), "boom") {
		t.Fatalf("got %v", err)
	}
	deleted := 0
	for _, c := range r.calls {
		if strings.Contains(c, " delete route ") {
			deleted++
		}
	}
	if deleted != 4 {
		t.Errorf("deleted %d routes, want all four: %q", deleted, r.calls)
	}
	if sockmark.BoundInterface() != 0 {
		t.Error("the sockets stayed tied to an interface after a failed install")
	}
}

func TestDesktopExitRoutesRemoveOnlyTheirOwnFourRoutesAndAreIdempotent(t *testing.T) {
	for _, goos := range []string{"windows", "darwin"} {
		r := &recordedRunner{fail: map[string]error{"": errors.New("not in table")}}
		x := newDesktopForTest(goos, r, fixedPhysical(1, nil))
		if err := x.Remove(); err != nil {
			t.Fatalf("%s: removing what is not there is not an error: %v", goos, err)
		}
		if len(r.calls) != 4 {
			t.Errorf("%s: %d calls, want 4: %q", goos, len(r.calls), r.calls)
		}
		for _, c := range r.calls {
			if !strings.Contains(c, "/1") && !strings.Contains(c, "8000::") {
				t.Errorf("%s: touched something that is not ours: %q", goos, c)
			}
		}
	}
}

func TestRouteInterfaceAndScutilParsing(t *testing.T) {
	out := "   route to: default\ndestination: default\n       mask: default\n    gateway: 192.0.2.1\n  interface: en0\n      flags: <UP,GATEWAY,DONE,STATIC,PRCLONING,GLOBAL>\n"
	if got := parseRouteInterface(out); got != "en0" {
		t.Errorf("interface %q", got)
	}
	if got := parseRouteInterface("nothing"); got != "" {
		t.Errorf("interface %q", got)
	}
	dns := "DNS configuration\n\nresolver #1\n  nameserver[0] : 192.0.2.53\n  nameserver[1] : 2001:db8::53\n  nameserver[2] : 192.0.2.54\n  if_index : 4 (en0)\n\nresolver #2\n  domain   : local\n  nameserver[0] : 203.0.113.9\n"
	got := parseScutilDNS(dns)
	if strings.Join(got, ",") != "192.0.2.53,192.0.2.54" {
		t.Errorf("servers %v (only the first resolver, IPv4 only)", got)
	}
}

func TestMacExitRoutesDeleteTheScopedDefaultOnlyWhenTheyAddedIt(t *testing.T) {
	r := &recordedRunner{}
	x := newDesktopForTest("darwin", r, fixedPhysical(4, nil))
	if err := x.Install(); err != nil {
		t.Fatal(err)
	}
	if err := x.Remove(); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(r.calls, "|"); !strings.Contains(got, "/sbin/route -n delete -ifscope en0 default 192.0.2.1") {
		t.Errorf("the scoped default this install added was left: %q", r.calls)
	}
	// Already there (the system made it): not ours, not deleted.
	r2 := &recordedRunner{fail: map[string]error{"/sbin/route -n add -ifscope": errors.New("route: writing to routing socket: File exists")}}
	x2 := newDesktopForTest("darwin", r2, fixedPhysical(4, nil))
	if err := x2.Install(); err != nil {
		t.Fatalf("a scoped default that exists is not an error: %v", err)
	}
	if err := x2.Remove(); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(r2.calls, "|"); strings.Contains(got, "delete -ifscope") {
		t.Errorf("deleted a scoped default that is not ours: %q", r2.calls)
	}
}

func TestRouteGatewayParsing(t *testing.T) {
	out := "   route to: default\n    gateway: 192.168.64.1\n  interface: en0\n"
	if got := parseRouteGateway(out); got != "192.168.64.1" {
		t.Errorf("gateway %q", got)
	}
	if got := parseRouteGateway("gateway: not-an-address\n"); got != "" {
		t.Errorf("gateway %q", got)
	}
}
