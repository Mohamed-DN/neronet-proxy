package dns

import (
	"net/netip"
	"testing"

	"github.com/sovereign/proxy/v4/pkg/control"
)

func TestThingsOfTwoHomesKeepTheirNamesApart(t *testing.T) {
	s := NewServer(Config{SingleAnswer: true})
	access := func(mapped, name, address string) []control.LANAccess {
		return []control.LANAccess{{Mapped: mapped, Names: []control.LANName{{Name: name, Address: address}}}}
	}
	s.UpdateNetmap(control.NetmapSelf{Name: "me", OverlayIPv4: "100.64.0.1", LANAccess: append(access("100.112.7.0/24", "nas.casa.corp.mesh", "100.112.7.60"), access("100.112.7.0/24", "google.com", "100.112.7.51")...)},
		[]control.NetmapPeer{
			{NodeID: "a", Name: "phone", AllowedIPs: []string{"100.64.0.9/32"}, LANAccess: access("100.113.7.0/24", "nas.nonna.corp.mesh", "100.113.7.60")},
			{NodeID: "b", Name: "liar", AllowedIPs: []string{"100.64.0.10/32"}, LANAccess: access("100.114.7.0/24", "bank.casa.corp.mesh", "100.64.0.9")},
			{NodeID: "c", Name: "x", DNSName: "tv.casa.corp.mesh", AllowedIPs: []string{"100.64.0.11/32"}, LANAccess: access("100.112.7.0/24", "tv.casa.corp.mesh", "100.112.7.60")},
		}, &control.DNSConfig{SearchDomains: []string{"corp.mesh", "mesh", "neronet"}})
	for name, want := range map[string]string{
		"nas.casa.corp.mesh": "100.112.7.60", "NAS.nonna.corp.mesh": "100.113.7.60",
		"tv.casa.corp.mesh": "100.64.0.11", "nas": "", "nas.casa": "", "bank.casa.corp.mesh": "", "google.com": "",
	} {
		ips, err := s.Lookup(t.Context(), name)
		if want == "" {
			if err == nil {
				t.Errorf("%s has the address %v", name, ips)
			}
			continue
		}
		if err != nil || len(ips) != 1 || !ips[0].Equal(netip.MustParseAddr(want).AsSlice()) {
			t.Errorf("%s: %v, %v; want %s", name, ips, err, want)
		}
	}
}

func TestADisplayNameWithADotIsNoNameOfTheMesh(t *testing.T) {
	s := NewServer(Config{SingleAnswer: true})
	home := []control.LANAccess{{Mapped: "100.112.7.0/24", Names: []control.LANName{{Name: "nas.casa.mesh", Address: "100.112.7.60"}}}}
	s.UpdateNetmap(control.NetmapSelf{Name: "me", OverlayIPv4: "100.64.0.1", LANAccess: home}, []control.NetmapPeer{
		{NodeID: "a", Name: "nas.casa.mesh", DNSName: "nas-casa-mesh.mesh", AllowedIPs: []string{"100.64.0.9/32"}},
		{NodeID: "b", Name: "nas.casa", AllowedIPs: []string{"100.64.0.10/32"}},
	}, &control.DNSConfig{SearchDomains: []string{"mesh"}})
	for name, want := range map[string]string{"nas.casa.mesh": "100.112.7.60", "nas-casa-mesh.mesh": "100.64.0.9", "nas-casa-mesh": "100.64.0.9"} {
		ips, err := s.Lookup(t.Context(), name)
		if err != nil || len(ips) != 1 || !ips[0].Equal(netip.MustParseAddr(want).AsSlice()) {
			t.Errorf("%s: %v, %v; want %s", name, ips, err, want)
		}
	}
}
