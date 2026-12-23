package meshnode

import (
	"fmt"
	"net"
	"net/netip"
	"testing"
)

// ADR 0044: a node knows whether it has an address to declare, so the app does not wait for a path nobody can dial.

func TestANodeThatWasToldToDeclareNothingDeclaresNothingAndKnowsIt(t *testing.T) {
	m := &netmapManager{listenPort: 51820, noEndpoints: true, stunServer: "stun.example.org:3478"}
	if got := m.Endpoints(); len(got) != 0 {
		t.Fatalf("a node told to declare nothing declared %v", got)
	}
	if m.canDeclare() {
		t.Fatal("a node told to declare nothing says it can")
	}
}

func TestANodeWithNoPortOrNoAddressCannotDeclare(t *testing.T) {
	if (&netmapManager{listenPort: 0}).canDeclare() {
		t.Fatal("a node with no WireGuard port says it can declare an address")
	}
}

func TestANodeWithAStunServerMayDeclareAnAddress(t *testing.T) {
	if !(&netmapManager{listenPort: 51820, stunServer: "stun.example.org:3478"}).canDeclare() {
		t.Fatal("a node with a STUN server says it cannot declare an address")
	}
}

func TestOperatorSettingNoEndpointsReachesTheNode(t *testing.T) {
	if !(Params{NoEndpoints: true}).operatorOptions().NoEndpoints {
		t.Fatal("NoEndpoints is read and never handed over")
	}
}

func TestHasDeclarableAddressAgreesWithTheDiscoveryItStandsFor(t *testing.T) {
	if got, want := HasDeclarableAddress(), len(discoverEndpoints(1, "")) > 0; got != want {
		t.Fatalf("HasDeclarableAddress = %v, discovery found %v", got, want)
	}
}

func TestTheStatedPublicEndpointIsDeclaredFirst(t *testing.T) {
	for in, want := range map[string]string{
		"203.0.113.10":        "203.0.113.10:51820",
		"203.0.113.10:4500":   "203.0.113.10:4500",
		"::ffff:203.0.113.10": "203.0.113.10:51820",
		"2001:db8::1":         "[2001:db8::1]:51820",
		"[2001:db8::1]:4500":  "[2001:db8::1]:4500",
	} {
		at, err := ParsePublicEndpoint(in)
		if err != nil {
			t.Errorf("%s: %v", in, err)
			continue
		}
		m := &netmapManager{listenPort: 51820, publicEndpoint: (Params{PublicEndpoint: at}).operatorOptions().PublicEndpoint}
		got := m.Endpoints()
		if len(got) == 0 || net.JoinHostPort(got[0].IPAddress, fmt.Sprint(got[0].Port)) != want || got[0].Protocol != "udp" {
			t.Errorf("%s: declared %+v, want %s first", in, got, want)
		}
		if len(got) > 0 && !got[0].IsSTUNDiscovered {
			t.Errorf("%s: not marked as reachable from outside, the control plane would sort it behind private addresses", in)
		}
		if !m.canDeclare() {
			t.Errorf("%s: the node says it has nothing to declare", in)
		}
		m.noEndpoints = true
		if len(m.Endpoints()) != 0 {
			t.Errorf("%s: declared although the node was told to declare nothing", in)
		}
	}
	for _, in := range []string{"example.org", "203.0.113.10:0x", "127.0.0.1", "0.0.0.0", "169.254.1.1", "224.0.0.1", "fe80::1%eth0", "100.64.0.1:51820", "fd7a:115c:a1e0::1"} {
		if at, err := ParsePublicEndpoint(in); err == nil {
			t.Errorf("%s was accepted as %s", in, at)
		}
	}
	if at, err := ParsePublicEndpoint(""); err != nil || len((&netmapManager{listenPort: 51820, publicEndpoint: at}).statedEndpoint()) != 0 {
		t.Errorf("nothing was stated, yet: %v, %v", at, err)
	}
}

func TestThePublishedPortIsDeclaredBesideTheOneTheRelaysSee(t *testing.T) {
	seen := []netip.AddrPort{netip.MustParseAddrPort("203.0.113.10:51830")}
	if got := withPublishedPort(seen, 0); len(got) != 1 {
		t.Errorf("no port is published, yet %v", got)
	}
	if got := fmt.Sprint(withPublishedPort(seen, 51820)); got != "[203.0.113.10:51830 203.0.113.10:51820]" {
		t.Errorf("declared %s", got)
	}
	m := &netmapManager{listenPort: 51830, publishedPort: 51820, publicEndpoint: netip.MustParseAddrPort("203.0.113.10:0")}
	if got := m.statedEndpoint(); len(got) != 1 || got[0].Port != 51820 {
		t.Errorf("an address stated without a port was declared as %+v", got)
	}
}
