package dataplane

import (
	"context"
	"io"
	"net"
	"net/netip"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
)

// A VLESS device is a stack inside the gateway (see lan_devices_test.go). AmneziaWG has the same test in
// awg_service_test.go.
func TestVirtualDeviceOpensServicesAndPages(t *testing.T) {
	checkServices(t, deviceAddr, func(g *testNode) ([]Peer, dialFunc) {
		device := VirtualSpec{ID: "dev-1", Addrs: []netip.Addr{netip.MustParseAddr(deviceAddr)}}
		if err := g.dev.SetVirtualDevices([]VirtualSpec{device}); err != nil {
			t.Fatal(err)
		}
		vd, _ := g.dev.VirtualDialer("dev-1")
		return nil, vd.DialContext
	})
}

// checkServices asks for services and pages at their own addresses, on the gateway itself and behind it, as the device
// with this address: those it may open answer as they do to a WireGuard device, the others do not. connect gives the
// gateway's peers for the device, if any, and its way in.
func checkServices(t *testing.T, address string, connect func(*testNode) ([]Peer, dialFunc)) {
	t.Helper()
	own := acl.NewNetstackFilter()
	own.UpdatePolicy(devicePolicy(gwAddr, nil, []acl.CompiledFilterRule{
		rule(address, acl.ProtocolTCP, 4451, acl.ActionAccept), rule(address, acl.ProtocolTCP, 2342, acl.ActionAccept)}))
	g := newTestNode(t, gwAddr+"/10", NewACLFilter(own))
	n := newTestNode(t, meshAddr+"/10", nil)
	devices, dial := connect(g)

	at := func(s string) netip.AddrPort { return netip.MustParseAddrPort(s) }
	table := services(t,
		ServiceAddress{Proto: ProtoTCP, At: at("100.127.0.1:445"), Node: at(gwAddr + ":4451")},
		ServiceAddress{Proto: ProtoTCP, At: at("100.127.0.2:445"), Node: at(meshAddr + ":4452")},
		ServiceAddress{Proto: ProtoTCP, At: at("100.127.0.3:443"), Node: at(gwAddr + ":2342"), Page: "photos"},
		ServiceAddress{Proto: ProtoTCP, At: at("100.127.0.4:443"), Node: at(meshAddr + ":2342"), Page: "notes"},
		ServiceAddress{Proto: ProtoTCP, At: at("100.127.1.1:445"), Node: at(gwAddr + ":4453")},
		ServiceAddress{Proto: ProtoTCP, At: at("100.127.1.2:445"), Node: at(meshAddr + ":4454")},
		ServiceAddress{Proto: ProtoTCP, At: at("100.127.1.3:443"), Node: at(gwAddr + ":2343"), Page: "closed"},
		ServiceAddress{Proto: ProtoTCP, At: at("100.127.1.4:443"), Node: at(meshAddr + ":2343"), Page: "closed"})
	there, back := n.peerEntry(), g.peerEntry()
	there.AllowedIPs = append(there.AllowedIPs, prefix32("100.127.0.2"), prefix32("100.127.0.4"), prefix32("100.127.1.2"), prefix32("100.127.1.4"))
	back.AllowedIPs = append(back.AllowedIPs, prefix32(address))
	if err := g.dev.SetPeers(append(devices, there)); err != nil {
		t.Fatal(err)
	}
	if err := n.dev.SetPeers([]Peer{back}); err != nil {
		t.Fatal(err)
	}
	filter := acl.NewNetstackFilter()
	filter.UpdatePolicy(devicePolicy(address, []acl.CompiledFilterRule{
		rule(meshAddr, acl.ProtocolTCP, 4452, acl.ActionAccept), rule(meshAddr, acl.ProtocolTCP, 2342, acl.ActionAccept)}, nil))
	forwarding := NewForwardTable()
	forwarding.AddDevice(netip.MustParseAddr(address), filter)
	g.dev.SetForwarding(forwarding)

	for _, d := range []struct {
		dev  *Device
		self string
	}{{g.dev, gwAddr}, {n.dev, meshAddr}} {
		// The door would take anybody: what refuses is the policy alone.
		if err := d.dev.SetDoorway(&Doorway{
			May: func(netip.Addr, ServiceAddress) bool { return true },
			Bring: func(_ context.Context, from netip.Addr, page string, _ bool) (net.Conn, error) {
				ours, theirs := net.Pipe()
				go func() {
					_, _ = io.WriteString(theirs, page+" for "+from.String())
					_ = theirs.Close()
				}()
				return ours, nil
			},
		}); err != nil {
			t.Fatal(err)
		}
		d.dev.SetServices(table(d.self))
		for _, port := range []string{"4451", "4452", "4453", "4454"} {
			callers(t, d.dev, d.self+":"+port)
		}
	}

	open := map[string]string{
		"100.127.0.1:445": gwAddr + ":4451 sees " + address,
		"100.127.0.2:445": meshAddr + ":4452 sees " + address,
		"100.127.0.3:443": "photos for " + address,
		"100.127.0.4:443": "notes for " + address,
	}
	for service, want := range open {
		if got, err := saidOver(dial, service, 12*time.Second); err != nil || got != want {
			t.Errorf("%s: %q, %v", service, got, err)
		}
	}
	for _, service := range []string{"100.127.1.1:445", "100.127.1.2:445", "100.127.1.3:443", "100.127.1.4:443", "100.127.0.1:4451", "100.127.0.3:2342"} {
		if got, err := saidOver(dial, service, 2*time.Second); err == nil {
			t.Errorf("%s, which the phone may not open, answers %q", service, got)
		}
	}
	// Services that are gone close their addresses at once.
	g.dev.SetServices(nil)
	for service := range open {
		if got, err := saidOver(dial, service, 2*time.Second); err == nil {
			t.Errorf("%s is gone and answers %q", service, got)
		}
	}
}
