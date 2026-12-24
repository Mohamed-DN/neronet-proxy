//go:build awg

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

// A phone on AmneziaWG opens services and pages at their own addresses as one on WireGuard does, on the gateway itself and
// behind it, and only those it may.
func TestAWGDeviceOpensServicesAndPages(t *testing.T) {
	own := acl.NewNetstackFilter()
	own.UpdatePolicy(devicePolicy(gwAddr, nil, []acl.CompiledFilterRule{
		rule(awgClientAddr, acl.ProtocolTCP, 4451, acl.ActionAccept), rule(awgClientAddr, acl.ProtocolTCP, 2342, acl.ActionAccept)}))
	g := newTestNode(t, gwAddr+"/10", NewACLFilter(own))
	n := newTestNode(t, meshAddr+"/10", nil)
	tnet, phone := newAWGStackClient(t, g, testAWG3Params())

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
	back.AllowedIPs = append(back.AllowedIPs, prefix32(awgClientAddr))
	if err := g.dev.SetPeers([]Peer{there, phone}); err != nil {
		t.Fatal(err)
	}
	if err := n.dev.SetPeers([]Peer{back}); err != nil {
		t.Fatal(err)
	}
	filter := acl.NewNetstackFilter()
	filter.UpdatePolicy(devicePolicy(awgClientAddr, []acl.CompiledFilterRule{
		rule(meshAddr, acl.ProtocolTCP, 4452, acl.ActionAccept), rule(meshAddr, acl.ProtocolTCP, 2342, acl.ActionAccept)}, nil))
	forwarding := NewForwardTable()
	forwarding.AddDevice(netip.MustParseAddr(awgClientAddr), filter)
	g.dev.SetForwarding(forwarding)

	for _, d := range []struct {
		dev  *Device
		self string
	}{{g.dev, gwAddr}, {n.dev, meshAddr}} {
		// The door would take anybody: what refuses is the policy alone.
		if err := d.dev.SetDoorway(&Doorway{
			May: func(netip.Addr, ServiceAddress) bool { return true },
			Bring: func(_ context.Context, from netip.Addr, page string) (net.Conn, error) {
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
		"100.127.0.1:445": gwAddr + ":4451 sees " + awgClientAddr,
		"100.127.0.2:445": meshAddr + ":4452 sees " + awgClientAddr,
		"100.127.0.3:443": "photos for " + awgClientAddr,
		"100.127.0.4:443": "notes for " + awgClientAddr,
	}
	for address, want := range open {
		if got, err := saidOver(tnet.DialContext, address, 12*time.Second); err != nil || got != want {
			t.Errorf("%s: %q, %v", address, got, err)
		}
	}
	for _, address := range []string{"100.127.1.1:445", "100.127.1.2:445", "100.127.1.3:443", "100.127.1.4:443", "100.127.0.1:4451", "100.127.0.3:2342"} {
		if got, err := saidOver(tnet.DialContext, address, 2*time.Second); err == nil {
			t.Errorf("%s, which the phone may not open, answers %q", address, got)
		}
	}
	// Services that are gone close their addresses at once.
	g.dev.SetServices(nil)
	for address := range open {
		if got, err := saidOver(tnet.DialContext, address, 2*time.Second); err == nil {
			t.Errorf("%s is gone and answers %q", address, got)
		}
	}
}
