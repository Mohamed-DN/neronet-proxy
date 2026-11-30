package meshnode

import (
	"testing"

	"github.com/sovereign/proxy/v4/pkg/dataplane"
	"github.com/sovereign/proxy/v4/pkg/transport"
)

func pinPeers() []dataplane.Peer {
	return []dataplane.Peer{
		{PublicKey: "aa", Paths: []transport.PathSpec{
			{Transport: transport.UDP, Address: "192.0.2.10:51820"},
			{Transport: transport.DERP, Address: "relay-a/aa"},
			{Transport: transport.DERP, Address: "relay-b/aa"},
		}},
		{PublicKey: "bb", Profile: true},
	}
}

func pathsOf(p dataplane.Peer) []string {
	var out []string
	for _, s := range p.Paths {
		out = append(out, s.Transport)
	}
	return out
}

func TestPinKeepsOnlyThePinnedTransportsPaths(t *testing.T) {
	var pin transportPin
	input := pinPeers()

	if got := pin.filterPeers(input); len(got[0].Paths) != 3 {
		t.Fatalf("no pin changed the paths: %v", pathsOf(got[0]))
	}
	if err := pin.set(transport.UDP); err != nil {
		t.Fatal(err)
	}
	got := pin.filterPeers(input)
	if p := pathsOf(got[0]); len(p) != 1 || p[0] != transport.UDP {
		t.Fatalf("udp pin kept %v", p)
	}
	if err := pin.set(transport.DERP); err != nil {
		t.Fatal(err)
	}
	got = pin.filterPeers(input)
	if p := pathsOf(got[0]); len(p) != 2 || p[0] != transport.DERP || p[1] != transport.DERP {
		t.Fatalf("derp pin kept %v", p)
	}
	if len(got[1].Paths) != 0 || !got[1].Profile {
		t.Fatalf("a profile device has no declared paths and must stay as it was: %+v", got[1])
	}
	if len(input[0].Paths) != 3 {
		t.Fatalf("the pin changed the caller's peers: %v", pathsOf(input[0]))
	}
}

func TestPinCannotWidenAPolicyAndRefusesUnknownNames(t *testing.T) {
	var pin transportPin
	for _, bad := range []string{"tls", "obfs", "wss", "UDP", "udp,derp"} {
		if err := pin.set(bad); err == nil {
			t.Errorf("pin accepted %q", bad)
		}
	}
	// Pinned to the relay with a peer that declares no relay path: no path at all, never a fallback to UDP.
	if err := pin.set(transport.DERP); err != nil {
		t.Fatal(err)
	}
	udpOnly := []dataplane.Peer{{PublicKey: "cc", Paths: []transport.PathSpec{{Transport: transport.UDP, Address: "192.0.2.11:51820"}}}}
	if got := pin.filterPeers(udpOnly); len(got[0].Paths) != 0 {
		t.Fatalf("the relay pin left a UDP path: %v", pathsOf(got[0]))
	}
}
