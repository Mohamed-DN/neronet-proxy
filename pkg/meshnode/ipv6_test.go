package meshnode

import (
	"maps"
	"net/netip"
	"testing"

	"github.com/sovereign/proxy/v4/pkg/control"
)

func TestIPv6AddressesArePairedOnlyWhenTheyAreCertain(t *testing.T) {
	doc := &control.NetmapResponse{
		Self: control.NetmapSelf{OverlayIPv4: "100.64.0.1", OverlayIPv6: "fd7a::1"},
		Peers: []control.NetmapPeer{
			{NodeID: "plain", AllowedIPs: []string{"100.64.0.2/32", "fd7a::2/128", "10.0.0.0/8"}},
			{NodeID: "gateway", AllowedIPs: []string{"100.64.0.3/32", "100.64.0.4/32", "fd7a::3/128"}},
			{NodeID: "no IPv4", AllowedIPs: []string{"fd7a::5/128"}},
			{NodeID: "profile", Profile: true, AllowedIPs: []string{"100.64.0.6/32", "fd7a::6/128"}},
			{NodeID: "claims mine", AllowedIPs: []string{"100.64.0.7/32", "fd7a::8/128"}},
			{NodeID: "claims mine too", AllowedIPs: []string{"100.64.0.8/32", "fd7a::8/128"}},
		},
	}
	want := map[netip.Addr]netip.Addr{
		netip.MustParseAddr("fd7a::1"): netip.MustParseAddr("100.64.0.1"),
		netip.MustParseAddr("fd7a::2"): netip.MustParseAddr("100.64.0.2"),
	}
	if got := ipv6Owners(doc); !maps.Equal(got, want) {
		t.Fatalf("%v", got)
	}
}
