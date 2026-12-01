package meshnode

import "testing"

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
