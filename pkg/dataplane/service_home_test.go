package dataplane

import (
	"bytes"
	"context"
	"io"
	"net"
	"net/netip"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
)

const homeAt = "192.168.1.178"

func homeService(home, at, node string) ServiceAddress {
	s := ServiceAddress{Proto: ProtoTCP, At: netip.MustParseAddrPort(at), Node: netip.MustParseAddrPort(node)}
	s.Home, _ = netip.ParseAddrPort(home)
	return s
}

// phoneAtHomeAddress gives the phone a profile with the home address in it, as its owner writes it.
func phoneAtHomeAddress(t *testing.T, tr *triangle, more ...string) {
	t.Helper()
	gw := tr.g.peerEntry()
	gw.AllowedIPs = []netip.Prefix{netip.MustParsePrefix("100.64.0.0/10"), prefix32(homeAt)}
	for _, a := range more {
		gw.AllowedIPs = append(gw.AllowedIPs, prefix32(a))
	}
	gw.PresharedKey = testPSK
	if err := tr.d.dev.SetPeers([]Peer{gw}); err != nil {
		t.Fatal(err)
	}
}

// The address a file server has at home opens it from a phone away from home, whether the gateway has the port itself or
// another device does. The address the service had before goes on working, side by side with it.
func TestAPhoneOpensAServiceAtItsHomeAddress(t *testing.T) {
	for name, host := range map[string]string{"the gateway leads there": gwAddr, "another device leads there": meshAddr} {
		t.Run(name, func(t *testing.T) {
			tr := newTriangle(t, devicePolicy(deviceAddr, []acl.CompiledFilterRule{
				rule(host, acl.ProtocolTCP, 4451, acl.ActionAccept)}, nil), true)
			phoneAtHomeAddress(t, tr, "192.168.1.179")
			list := services(t, homeService(homeAt+":445", serviceAt+":445", host+":4451"),
				homeService("192.168.1.179:445", "100.127.0.9:445", host+":4453"))
			there := tr.n.peerEntry()
			there.AllowedIPs = append(there.AllowedIPs, prefix32(serviceAt))
			phone := tr.d.peerEntry()
			phone.PresharedKey, phone.Endpoint = testPSK, ""
			if err := tr.g.dev.SetPeers([]Peer{there, phone}); err != nil {
				t.Fatal(err)
			}
			if host == gwAddr {
				// What the control plane sends the gateway itself, for its own port.
				own := acl.NewNetstackFilter()
				own.UpdatePolicy(devicePolicy(gwAddr, nil, []acl.CompiledFilterRule{rule(deviceAddr, acl.ProtocolTCP, 4451, acl.ActionAccept)}))
				tr.g.dev.filter.filter = NewACLFilter(own)
			}
			tr.g.dev.SetServices(list(gwAddr))
			tr.n.dev.SetServices(list(meshAddr))
			program := tr.n.dev
			if host == gwAddr {
				program = tr.g.dev
			}
			for _, port := range []string{"4451", "4452", "4453"} {
				callers(t, program, host+":"+port)
			}
			want := host + ":4451 sees " + deviceAddr
			for _, address := range []string{homeAt + ":445", serviceAt + ":445", host + ":4451", homeAt + ":445"} {
				if got, err := said(tr.d.dev, address, 12*time.Second); err != nil || got != want {
					t.Errorf("%s: %q, %v", address, got, err)
				}
			}
			for what, address := range map[string]string{"another port at home": homeAt + ":80", "the device's port there": homeAt + ":4451",
				"a service the phone may not use": "192.168.1.179:445"} {
				if got, err := said(tr.d.dev, address, 3*time.Second); err == nil {
					t.Errorf("%s answers %q", what, got)
				}
			}
			tr.dFilter.UpdatePolicy(devicePolicy(deviceAddr, nil, nil))
			if host == meshAddr {
				if got, err := said(tr.d.dev, homeAt+":445", 3*time.Second); err == nil {
					t.Errorf("without the access it answers %q", got)
				}
			}
			tr.g.dev.SetServices(services(t, homeService("", serviceAt+":445", host+":4451"))(gwAddr))
			if got, err := said(tr.d.dev, homeAt+":445", 3*time.Second); err == nil {
				t.Errorf("switched off it answers %q", got)
			}
		})
	}
}

// A file server and the Files app open several connections to one address. All of them stay whole, beside one at the
// address of the device.
func TestConnectionsToAHomeAddressStandSideBySide(t *testing.T) {
	tr := newTriangle(t, devicePolicy(deviceAddr, []acl.CompiledFilterRule{rule(meshAddr, acl.ProtocolTCP, 445, acl.ActionAccept)}, nil), true)
	phoneAtHomeAddress(t, tr)
	list := services(t, homeService(homeAt+":445", serviceAt+":445", meshAddr+":445"))
	tr.g.dev.SetServices(list(gwAddr))
	tr.n.dev.SetServices(list(meshAddr))
	l, err := tr.n.dev.Listen("tcp", meshAddr+":445")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close() })
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func() { _, _ = io.Copy(c, c); _ = c.Close() }()
		}
	}()
	var open []net.Conn
	for _, address := range []string{homeAt + ":445", homeAt + ":445", meshAddr + ":445", homeAt + ":445"} {
		ctx, stop := context.WithTimeout(context.Background(), 12*time.Second)
		c, err := tr.d.dev.DialContext(ctx, "tcp", address)
		stop()
		if err != nil {
			t.Fatalf("%s: %v", address, err)
		}
		t.Cleanup(func() { _ = c.Close() })
		open = append(open, c)
	}
	done := make(chan error, len(open))
	for i, c := range open {
		go func() {
			_ = c.SetDeadline(time.Now().Add(20 * time.Second))
			sent := bytes.Repeat([]byte{byte(i + 1)}, 1<<20)
			go func() { _, _ = c.Write(sent) }()
			got := make([]byte, len(sent))
			_, err := io.ReadFull(c, got)
			if err == nil && !bytes.Equal(got, sent) {
				err = io.ErrUnexpectedEOF
			}
			done <- err
		}()
	}
	for range open {
		if err := <-done; err != nil {
			t.Error(err)
		}
	}
}

func TestAHomeAddressIsAPrivateOneOfOneService(t *testing.T) {
	table := NewServiceTable([]ServiceAddress{
		homeService(homeAt+":445", "100.127.0.7:445", meshAddr+":4451"),
		homeService(homeAt+":445", "100.127.0.8:445", meshAddr+":4452"),     // a second time
		homeService(homeAt+":9443", "100.127.0.9:9443", meshAddr+":9443"),   // another port there
		homeService("192.0.2.9:445", "100.127.0.10:445", meshAddr+":4453"),  // of the Internet
		homeService("100.64.0.9:445", "100.127.0.11:445", meshAddr+":4454"), // of a device
		homeService(homeAt+":0", "100.127.0.12:445", meshAddr+":4455"),      // no port
		homeService("[fd00::1]:445", "100.127.0.13:445", meshAddr+":4456"),  // no IPv4
		{Proto: ProtoUDP, At: netip.MustParseAddrPort("100.127.0.14:53"), Node: // over UDP
		netip.MustParseAddrPort(meshAddr + ":53"), Home:                        netip.MustParseAddrPort(homeAt + ":53")},
	})
	if table.Len() != 8 || len(table.home) != 2 || table.home[netip.MustParseAddrPort(homeAt+":445")].Node.Port() != 4451 {
		t.Errorf("%d services, at home %v", table.Len(), table.home)
	}
	raw := packetTo(ProtoTCP, netip.MustParseAddrPort(deviceAddr+":40000"), netip.MustParseAddrPort(homeAt+":445"), nil)
	p, _ := ParsePacket(raw)
	for what, change := range map[string]func(*Packet){"a later part": func(p *Packet) { p.Fragment = true }, "a first part": func(p *Packet) { p.First = true },
		"UDP": func(p *Packet) { p.Protocol = ProtoUDP }, "another port": func(p *Packet) { p.DstPort = 446 }} {
		other := p
		change(&other)
		if table.fromHome(bytes.Clone(raw), other) {
			t.Errorf("%s was taken", what)
		}
	}
	if !table.fromHome(raw, p) || ones(raw[:20]) != 0xffff || transportSum(raw) != 0xffff {
		t.Error("a checksum is wrong")
	}
}

// Only what a phone behind this node sends is meant: a device of the mesh has no way there.
func TestADeviceOfTheMeshDoesNotUseAHomeAddress(t *testing.T) {
	fake := newFakeTUN()
	f := newFilteredTUN(fake, nil)
	table := NewServiceTable([]ServiceAddress{homeService(homeAt+":445", serviceAt+":445", meshAddr+":4451")}, netip.MustParseAddr(meshAddr))
	table.flows = newServiceFlows()
	f.services.Store(table)
	b := packetTo(ProtoTCP, netip.MustParseAddrPort(otherAddr+":40000"), netip.MustParseAddrPort(homeAt+":445"), nil)
	was := bytes.Clone(b)
	if _, err := f.Write([][]byte{b}, 0); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(b, was) {
		t.Error("the packet was changed")
	}
}

// One port of a phone may go from one address of a service to another. The answers come from the one it called last.
func TestAnAnswerComesFromTheAddressCalledLast(t *testing.T) {
	client, node := netip.MustParseAddrPort(deviceAddr+":40000"), netip.MustParseAddrPort(meshAddr+":4451")
	fake := newFakeTUN()
	f := newFilteredTUN(fake, nil)
	table := NewServiceTable([]ServiceAddress{homeService(homeAt+":445", serviceAt+":445", node.String())}, node.Addr())
	table.flows = newServiceFlows()
	f.services.Store(table)
	phones := NewForwardTable()
	phones.AddDevice(client.Addr(), acl.NewNetstackFilter())
	f.forward.Store(phones)
	f.local = []netip.Addr{node.Addr()}
	home, own := netip.MustParseAddrPort(homeAt+":445"), netip.MustParseAddrPort(serviceAt+":445")
	for i, at := range []netip.AddrPort{home, own, home, node, home, node, own, node, own, home, home} {
		in := packetTo(ProtoTCP, client, at, nil)
		if _, err := f.Write([][]byte{in}, 0); err != nil {
			t.Fatal(err)
		}
		out := packetTo(ProtoTCP, node, client, nil)
		table.answer(out)
		table.answerHome(out)
		p, _ := ParsePacket(out)
		if got := netip.AddrPortFrom(p.Src, p.SrcPort); got != at || ones(out[:20]) != 0xffff || transportSum(out) != 0xffff {
			t.Errorf("packet %d to %s is answered from %s", i, at, got)
		}
	}
}
