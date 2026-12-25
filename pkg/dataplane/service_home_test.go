package dataplane

import (
	"bytes"
	"context"
	"io"
	"net"
	"net/netip"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"

	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/dns"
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

// homeGateway is the filter of a gateway with one phone behind it, which may open the ports.
func homeGateway(t *testing.T, table *ServiceTable, node netip.Addr, ports ...uint16) (*filteredTUN, *acl.NetstackFilter) {
	t.Helper()
	f := newFilteredTUN(newFakeTUN(), nil)
	table.flows = newServiceFlows()
	f.services.Store(table)
	var rules []acl.CompiledFilterRule
	for _, port := range ports {
		rules = append(rules, rule(node.String(), acl.ProtocolTCP, port, acl.ActionAccept))
	}
	may := acl.NewNetstackFilter()
	may.UpdatePolicy(devicePolicy(deviceAddr, rules, nil))
	phones := NewForwardTable()
	phones.AddDevice(netip.MustParseAddr(deviceAddr), may)
	f.forward.Store(phones)
	f.local = []netip.Addr{node}
	return f, may
}

// One port of a phone may go from one address of a service to another. The answers come from the one it called last. A name
// that leads home has one address for all that is on the machine there, each at its own port.
func TestAnAnswerComesFromTheAddressCalledLast(t *testing.T) {
	client := netip.MustParseAddrPort(deviceAddr + ":40000")
	files, page := netip.MustParseAddrPort(meshAddr+":4451"), netip.MustParseAddrPort(meshAddr+":8080")
	table := NewServiceTable([]ServiceAddress{homeService(homeAt+":445", serviceAt+":445", files.String()),
		homeService(homeAt+":80", "100.127.0.8:80", page.String()),
		homeService("192.168.1.9:22", "100.127.0.9:22", meshAddr+":2222")}, files.Addr())
	f, _ := homeGateway(t, table, files.Addr())
	call := func(at string, node netip.AddrPort) bool {
		to := netip.MustParseAddrPort(at)
		in := packetTo(ProtoTCP, client, to, nil)
		if _, err := f.Write([][]byte{in}, 0); err != nil {
			t.Fatal(err)
		}
		if p, _ := ParsePacket(in); netip.AddrPortFrom(p.Dst, p.DstPort) != node {
			return false
		}
		out := packetTo(ProtoTCP, node, client, nil)
		table.answer(out)
		table.answerHome(out)
		p, _ := ParsePacket(out)
		if got := netip.AddrPortFrom(p.Src, p.SrcPort); got != to || ones(out[:20]) != 0xffff || transportSum(out) != 0xffff {
			t.Errorf("a packet to %s is answered from %s", at, got)
		}
		return true
	}
	for _, at := range []string{homeAt, "100.127.0.8", serviceAt, homeAt, "100.127.0.8", "100.127.0.8", serviceAt, homeAt} {
		if !call(at+":445", files) || !call(at+":80", page) {
			t.Errorf("a service is not at %s", at)
		}
	}
	if !call(files.String(), files) || !call(homeAt+":445", files) || !call(files.String(), files) {
		t.Error("the address of the device")
	}
	for _, at := range []string{serviceAt + ":22", "100.127.0.9:445", serviceAt + ":4451", homeAt + ":22", "100.127.0.10:445"} {
		if call(at, files) || call(at, page) {
			t.Errorf("%s leads to a service", at)
		}
	}
}

// The door's page keeps its own port, and is the last to stand for the machine behind it.
func TestAPageStandsForItsMachineOnlyWhenNothingElseDoes(t *testing.T) {
	page := homeService(homeAt+":2283", "100.127.0.3:443", meshAddr+":2283")
	page.Page = "photos"
	all := func(netip.Addr, *dns.Door) bool { return true }
	host := netip.MustParseAddr(homeAt)
	if at, ok := NewServiceTable([]ServiceAddress{page}).away(host, all); !ok || at != page.At.Addr() {
		t.Errorf("alone it is at %v", at)
	}
	table := NewServiceTable([]ServiceAddress{page, homeService(homeAt+":443", "100.127.0.9:443", meshAddr+":4430"),
		homeService(homeAt+":445", "100.127.0.8:445", meshAddr+":445"), homeService(homeAt+":80", "100.127.0.10:80", meshAddr+":8080")})
	if at, _ := table.away(host, all); at.String() != "100.127.0.8" {
		t.Errorf("beside others the machine is at %v", at)
	}
	for _, port := range []uint16{443, 80} {
		if s, is := table.meantHome(lanTCP(deviceAddr, "100.127.0.3", port)); is {
			t.Errorf("port %d of the page leads past the door, to %v", port, s.Node)
		}
	}
	if s, is := table.meantHome(lanTCP(deviceAddr, "100.127.0.8", 80)); !is || s.Node.Port() != 8080 {
		t.Error("what is at port 80 of the machine is not beside the files")
	}
	if s, is := table.meantHome(lanTCP(deviceAddr, "100.127.0.8", 2283)); !is || s.Node != page.Node {
		t.Error("the program of the page is not beside the files")
	}
}

func dnsAnswer(t *testing.T, name string, kind dnsmessage.Type, bodies ...dnsmessage.ResourceBody) (query, answer []byte) {
	t.Helper()
	n := dnsmessage.MustNewName(name)
	m := dnsmessage.Message{Header: dnsmessage.Header{ID: 7, RecursionDesired: true},
		Questions: []dnsmessage.Question{{Name: n, Type: kind, Class: dnsmessage.ClassINET}}}
	query, err := m.Pack()
	if err != nil {
		t.Fatal(err)
	}
	m.Response, m.AuthenticData = true, true
	for _, b := range bodies {
		of := dnsmessage.TypeA
		switch b.(type) {
		case *dnsmessage.AAAAResource:
			of = dnsmessage.TypeAAAA
		case *dnsmessage.CNAMEResource:
			of = dnsmessage.TypeCNAME
		case *dnsmessage.UnknownResource:
			of = kind
		}
		m.Answers = append(m.Answers, dnsmessage.Resource{Header: dnsmessage.ResourceHeader{Name: n, Type: of, Class: dnsmessage.ClassINET, TTL: 3600}, Body: b})
	}
	if answer, err = m.Pack(); err != nil {
		t.Fatal(err)
	}
	return query, answer
}

func aRecord(a string) *dnsmessage.AResource {
	return &dnsmessage.AResource{A: netip.MustParseAddr(a).As4()}
}

// Any name with a home address in its answer leads to the service there, for a device that may open it. Nothing else in
// the DNS changes, and a device that may not open it learns nothing.
func TestANameThatLeadsHomeLeadsToTheService(t *testing.T) {
	node := netip.MustParseAddr(meshAddr)
	f, may := homeGateway(t, NewServiceTable([]ServiceAddress{homeService(homeAt+":445", serviceAt+":445", meshAddr+":4451"),
		homeService(homeAt+":80", "100.127.0.3:80", meshAddr+":8080"),
		homeService("192.168.1.9:22", "100.127.0.9:22", meshAddr+":2222")}), node, 4451, 2222)
	phone := netip.MustParseAddr(deviceAddr)
	never := func([]byte) ([]byte, error) { t.Error("another question was asked"); return nil, io.EOF }
	for _, c := range []struct{ name, said, want string }{
		{"files.example.org.", homeAt, serviceAt}, // not 100.127.0.3, which this device may not open
		{"photos.example.net.", homeAt, serviceAt},
		{"box.example.org.", "192.168.1.9", "100.127.0.9"},
		{"other.example.org.", "192.168.1.179", "192.168.1.179"},
		{"public.example.org.", "192.0.2.7", "192.0.2.7"},
	} {
		query, answer := dnsAnswer(t, c.name, dnsmessage.TypeA, &dnsmessage.CNAMEResource{CNAME: dnsmessage.MustNewName("home.example.org.")}, aRecord(c.said))
		was := bytes.Clone(answer)
		var m dnsmessage.Message
		if err := m.Unpack(f.homeNames(query, answer, phone, never)); err != nil {
			t.Fatal(err)
		}
		if got := aOf(t, m); len(got) != 1 || got[0].String() != c.want {
			t.Errorf("%s: %v, want %s", c.name, got, c.want)
		}
		if changed := c.said != c.want; changed && m.Answers[1].Header.TTL != homeNameTTL || changed == m.AuthenticData || !changed && !bytes.Equal(answer, was) {
			t.Errorf("%s: %+v", c.name, m)
		}
	}

	// Somebody without the access, and this phone once it is taken away, hear what the DNS says.
	query, answer := dnsAnswer(t, "files.example.org.", dnsmessage.TypeA, aRecord(homeAt))
	was := bytes.Clone(answer)
	if got := f.homeNames(query, answer, netip.MustParseAddr(otherAddr), never); !bytes.Equal(got, was) {
		t.Error("another device hears of the service")
	}
	may.UpdatePolicy(devicePolicy(deviceAddr, nil, nil))
	if got := f.homeNames(query, answer, phone, never); !bytes.Equal(got, was) {
		t.Error("without the access the phone still hears of the service")
	}
}

// A machine at home can have an address of IPv6 under the same name, or say more of itself in a record for browsers (HTTPS):
// by either a phone would go past the mesh.
func TestANameThatLeadsHomeHasNoOtherWay(t *testing.T) {
	f, _ := homeGateway(t, NewServiceTable([]ServiceAddress{homeService(homeAt+":445", serviceAt+":445", meshAddr+":4451")}), netip.MustParseAddr(meshAddr), 4451)
	phone := netip.MustParseAddr(deviceAddr)
	six := &dnsmessage.AAAAResource{AAAA: netip.MustParseAddr("2001:db8::9").As16()}
	// Priority 1, the same name, and an ipv4hint.
	browsers := &dnsmessage.UnknownResource{Type: dnsTypeHTTPS, Data: []byte{0, 1, 0, 0, 4, 0, 4, 192, 0, 2, 7}}
	type question struct {
		kind dnsmessage.Type
		four string
	}
	for q, kept := range map[question]bool{
		{dnsmessage.TypeAAAA, homeAt}: false, {dnsmessage.TypeAAAA, "192.0.2.7"}: true, {dnsmessage.TypeAAAA, ""}: true,
		{dnsTypeHTTPS, homeAt}: false, {dnsTypeHTTPS, "192.0.2.7"}: true, {dnsTypeHTTPS, ""}: true,
	} {
		four, body := q.four, dnsmessage.ResourceBody(six)
		if q.kind == dnsTypeHTTPS {
			body = browsers
		}
		query, answer := dnsAnswer(t, "files.example.org.", q.kind, body)
		was := bytes.Clone(answer)
		got := f.homeNames(query, answer, phone, func(q []byte) ([]byte, error) {
			var asked dnsmessage.Message
			if err := asked.Unpack(q); err != nil || asked.Questions[0].Type != dnsmessage.TypeA {
				t.Errorf("asked %+v, %v", asked, err)
			}
			if four == "" {
				return nil, io.EOF
			}
			_, a := dnsAnswer(t, "files.example.org.", dnsmessage.TypeA, aRecord(four))
			return a, nil
		})
		var m dnsmessage.Message
		if err := m.Unpack(got); err != nil || m.RCode != dnsmessage.RCodeSuccess || !m.Response || m.ID != 7 || len(m.Questions) != 1 ||
			(len(m.Answers) == 1) != kept || kept != bytes.Equal(got, was) {
			t.Errorf("%+v: %+v, %v", q, m, err)
		}
	}
	// None to take away, none to ask about.
	for _, kind := range []dnsmessage.Type{dnsmessage.TypeAAAA, dnsTypeHTTPS} {
		query, answer := dnsAnswer(t, "files.example.org.", kind)
		f.homeNames(query, answer, phone, func([]byte) ([]byte, error) { t.Error("asked"); return nil, io.EOF })
	}
}

func FuzzHomeNames(f *testing.F) {
	g, _ := homeGateway(&testing.T{}, NewServiceTable([]ServiceAddress{homeService(homeAt+":445", serviceAt+":445", meshAddr+":4451")}), netip.MustParseAddr(meshAddr), 4451)
	query, answer := dnsAnswer(&testing.T{}, "files.example.org.", dnsmessage.TypeA, aRecord(homeAt))
	f.Add(query, answer)
	six, answer6 := dnsAnswer(&testing.T{}, "files.example.org.", dnsmessage.TypeAAAA, &dnsmessage.AAAAResource{})
	f.Add(six, answer6)
	f.Add(query, answer[:40])
	browsers, answer65 := dnsAnswer(&testing.T{}, "files.example.org.", dnsTypeHTTPS, &dnsmessage.UnknownResource{Type: dnsTypeHTTPS, Data: []byte{0, 1, 0}})
	f.Add(browsers, answer65)
	f.Fuzz(func(t *testing.T, query, answer []byte) {
		n := len(answer)
		got := g.homeNames(query, answer, netip.MustParseAddr(deviceAddr), func([]byte) ([]byte, error) { return bytes.Clone(answer), nil })
		if len(got) != n && len(got) > len(query) {
			t.Errorf("%d bytes became %d", n, len(got))
		}
	})
}
