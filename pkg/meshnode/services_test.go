package meshnode

import (
	"net/netip"
	"slices"
	"testing"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
)

func TestTheAddressOfAServiceGoesToTheDeviceThatHasIt(t *testing.T) {
	doc := &control.NetmapResponse{DNS: &control.DNSConfig{Services: []control.ServiceName{
		{Name: "files.casa.neronet", Address: "100.64.0.2", Protocol: "TCP", Port: 4451, At: "100.127.0.7", AtPort: 445, Home: "192.168.1.178:445"},
		{Name: "talk.casa.neronet", Address: "100.64.0.2", Protocol: "UDP", Port: 5000, At: "100.127.0.8", AtPort: 5000},
		{Name: "old.casa.neronet", Address: "100.64.0.2", Protocol: "TCP", Port: 80},
		{Name: "device.casa.neronet", Address: "100.64.0.2", Protocol: "TCP", Port: 80, At: "100.64.0.1", AtPort: 80},
		{Name: "gone.casa.neronet", Address: "100.64.0.99", Protocol: "TCP", Port: 80, At: "100.127.0.9", AtPort: 80},
	}}}
	services := serviceAddresses(doc)
	if len(services) != 3 || services[0].Proto != dataplane.ProtoTCP || services[1].Proto != dataplane.ProtoUDP {
		t.Fatalf("read %+v", services)
	}
	if services[0].Home != netip.MustParseAddrPort("192.168.1.178:445") || services[1].Home.IsValid() {
		t.Errorf("at home %v and %v", services[0].Home, services[1].Home)
	}
	host := func(a string) netip.Prefix { return netip.MustParsePrefix(a + "/32") }
	peers := []dataplane.Peer{
		// A route around the address is not the address.
		{PublicKey: "router", AllowedIPs: []netip.Prefix{host("100.64.0.3"), netip.MustParsePrefix("100.64.0.0/24")}},
		{PublicKey: "phone", Profile: true, AllowedIPs: []netip.Prefix{host("100.64.0.2")}},
		{PublicKey: "nas", AllowedIPs: []netip.Prefix{host("100.64.0.2")}},
	}
	out := withServices(peers, services)
	if len(out[0].AllowedIPs) != 2 || len(out[1].AllowedIPs) != 1 {
		t.Errorf("somebody else got an address: %v, %v", out[0].AllowedIPs, out[1].AllowedIPs)
	}
	if !slices.Equal(out[2].AllowedIPs, []netip.Prefix{host("100.64.0.2"), host("100.127.0.7"), host("100.127.0.8")}) {
		t.Errorf("the device has %v", out[2].AllowedIPs)
	}
	if len(peers[2].AllowedIPs) != 1 {
		t.Error("the list that came in was changed")
	}
}
