package dataplane

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/netip"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
)

const serviceAt = "100.127.0.7"

// packetTo builds a whole IPv4 packet with right checksums.
func packetTo(proto uint8, from, to netip.AddrPort, payload []byte) []byte {
	head, sumAt := 20, 16
	if proto == ProtoUDP {
		head, sumAt = 8, 6
	}
	b := make([]byte, 20+head+len(payload))
	b[0], b[8], b[9] = 0x45, 64, proto
	binary.BigEndian.PutUint16(b[2:], uint16(len(b)))
	src, dst := from.Addr().As4(), to.Addr().As4()
	copy(b[12:], src[:])
	copy(b[16:], dst[:])
	binary.BigEndian.PutUint16(b[10:], ^ones(b[:20]))
	seg := b[20:]
	binary.BigEndian.PutUint16(seg, from.Port())
	binary.BigEndian.PutUint16(seg[2:], to.Port())
	if proto == ProtoUDP {
		binary.BigEndian.PutUint16(seg[4:], uint16(len(seg)))
	} else {
		seg[12], seg[13] = 5<<4, 0x10
	}
	copy(seg[head:], payload)
	sum := ^transportSum(b)
	if proto == ProtoUDP && sum == 0 {
		sum = 0xffff
	}
	binary.BigEndian.PutUint16(seg[sumAt:], sum)
	return b
}

func ones(b []byte) uint16 {
	var s uint32
	for i := 0; i < len(b); i += 2 {
		w := uint32(b[i]) << 8
		if i+1 < len(b) {
			w |= uint32(b[i+1])
		}
		s += w
	}
	for s>>16 != 0 {
		s = s&0xffff + s>>16
	}
	return uint16(s)
}

// transportSum is all ones for a packet whose TCP or UDP checksum is right.
func transportSum(b []byte) uint16 {
	pseudo := append(bytes.Clone(b[12:20]), 0, b[9], byte((len(b)-20)>>8), byte(len(b)-20))
	return ones(append(pseudo, b[20:]...))
}

func TestChecksumsStayRightWhenAnAddressChanges(t *testing.T) {
	from, to := netip.MustParseAddrPort(deviceAddr+":40000"), netip.MustParseAddrPort(serviceAt+":445")
	for _, proto := range []uint8{ProtoTCP, ProtoUDP} {
		for n := range 300 {
			payload := bytes.Repeat([]byte{byte(n), 0xff}, n)[:n]
			for _, side := range []struct{ address, port int }{{12, 0}, {16, 2}} {
				b := packetTo(proto, from, to, payload)
				next := netip.AddrPortFrom(netip.AddrFrom4([4]byte{100, 64, byte(n), byte(255 - n)}), uint16(n*217+1))
				readdress(b, side.address, side.port, next)
				if ones(b[:20]) != 0xffff || transportSum(b) != 0xffff {
					t.Fatalf("protocol %d, %d bytes: a checksum is wrong", proto, n)
				}
				p, ok := ParsePacket(b)
				got := netip.AddrPortFrom(p.Dst, p.DstPort)
				if side.address == 12 {
					got = netip.AddrPortFrom(p.Src, p.SrcPort)
				}
				if !ok || got != next || !bytes.HasSuffix(b, payload) {
					t.Fatalf("got %s, want %s", got, next)
				}
			}
		}
	}
	none := packetTo(ProtoUDP, from, to, nil)
	copy(none[26:28], []byte{0, 0})
	readdress(none, 16, 2, netip.MustParseAddrPort(meshAddr+":53"))
	if none[26]|none[27] != 0 {
		t.Error("a packet sent without a checksum was given one")
	}
	for _, proto := range []uint8{ProtoTCP, ProtoUDP} {
		whole := packetTo(proto, from, to, nil)
		table := NewServiceTable([]ServiceAddress{{Proto: proto, At: to, Node: from}}, from.Addr())
		for n := 24; n < len(whole); n++ {
			b := bytes.Clone(whole[:n])
			binary.BigEndian.PutUint16(b[2:], uint16(n))
			if p, ok := ParsePacket(b); ok {
				table.deliver(b, p)
			}
			readdress(b, 12, 0, to)
		}
	}
}

func services(t *testing.T, list ...ServiceAddress) func(local string) *ServiceTable {
	t.Helper()
	return func(local string) *ServiceTable { return NewServiceTable(list, netip.MustParseAddr(local)) }
}

func TestAServiceIsOnePortOfItsAddress(t *testing.T) {
	node := netip.MustParseAddrPort(meshAddr + ":4451")
	table := NewServiceTable([]ServiceAddress{
		{Proto: ProtoTCP, At: netip.MustParseAddrPort(serviceAt + ":445"), Node: node},
		{Proto: ProtoTCP, At: netip.MustParseAddrPort("100.64.0.9:445"), Node: node},  // the address of a device
		{Proto: ProtoTCP, At: netip.MustParseAddrPort("100.112.1.9:445"), Node: node}, // of a home
		{Proto: ProtoTCP, At: netip.MustParseAddrPort(serviceAt + ":80"), Node: node}, // a second time
	})
	if table.Len() != 1 {
		t.Fatalf("%d services, want 1", table.Len())
	}
	p := lanTCP(deviceAddr, serviceAt, 445)
	if got, ok := table.meant(p); !ok || got.Dst != node.Addr() || got.DstPort != 4451 || got.Src != p.Src {
		t.Errorf("meant %v, %v", got, ok)
	}
	if got, ok := table.meant(reversed(p)); !ok || got.Src != node.Addr() || got.SrcPort != 4451 {
		t.Errorf("the answer is meant as %v, %v", got, ok)
	}
	for what, change := range map[string]func(*Packet){
		"another port": func(p *Packet) { p.DstPort = 4451 }, "UDP": func(p *Packet) { p.Protocol = ProtoUDP },
		"a ping": func(p *Packet) { p.Protocol = ProtoICMPv4 }, "a later part": func(p *Packet) { p.Fragment = true },
		"a first part": func(p *Packet) { p.First = true },
	} {
		other := p
		change(&other)
		if _, ok := table.meant(other); ok {
			t.Errorf("%s passed", what)
		}
	}
	if got, ok := table.meant(lanTCP(deviceAddr, meshAddr, 80)); !ok || got.DstPort != 80 {
		t.Error("a packet between devices was changed")
	}
}

// callers answers each connection with the address it came from.
func callers(t *testing.T, d *Device, address string) {
	t.Helper()
	l, err := d.Listen("tcp", address)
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
			host, _, _ := net.SplitHostPort(c.RemoteAddr().String())
			_, _ = io.WriteString(c, address+" sees "+host)
			_ = c.Close()
		}
	}()
}

func said(from *Device, address string, total time.Duration) (string, error) {
	return saidOver(from.DialContext, address, total)
}

func saidOver(dial dialFunc, address string, total time.Duration) (string, error) {
	err := errors.New("not tried")
	for end := time.Now().Add(total); time.Now().Before(end); {
		var c net.Conn
		ctx, stop := context.WithTimeout(context.Background(), 2*time.Second)
		if c, err = dial(ctx, "tcp", address); err == nil {
			_ = c.SetDeadline(time.Now().Add(2 * time.Second))
			var b []byte
			b, err = io.ReadAll(c)
			_ = c.Close()
			if err == nil {
				stop()
				return string(b), nil
			}
		}
		stop()
	}
	return "", err
}

// A phone with a store app reaches two services behind one device through its gateway, both at the port people expect. Each
// program sees the phone itself.
func TestADeviceOpensServicesAtTheirOwnAddresses(t *testing.T) {
	tr := newTriangle(t, devicePolicy(deviceAddr, []acl.CompiledFilterRule{
		rule(meshAddr, acl.ProtocolTCP, 4451, acl.ActionAccept), rule(meshAddr, acl.ProtocolTCP, 4452, acl.ActionAccept),
	}, nil), true)
	table := services(t,
		ServiceAddress{Proto: ProtoTCP, At: netip.MustParseAddrPort(serviceAt + ":445"), Node: netip.MustParseAddrPort(meshAddr + ":4451")},
		ServiceAddress{Proto: ProtoTCP, At: netip.MustParseAddrPort("100.127.0.8:445"), Node: netip.MustParseAddrPort(meshAddr + ":4452")},
		ServiceAddress{Proto: ProtoTCP, At: netip.MustParseAddrPort("100.127.0.9:445"), Node: netip.MustParseAddrPort(meshAddr + ":4453")})
	there := tr.n.peerEntry()
	there.AllowedIPs = append(there.AllowedIPs, prefix32(serviceAt), prefix32("100.127.0.8"), prefix32("100.127.0.9"))
	phone := tr.d.peerEntry()
	phone.PresharedKey, phone.Endpoint = testPSK, ""
	if err := tr.g.dev.SetPeers([]Peer{there, phone}); err != nil {
		t.Fatal(err)
	}
	tr.g.dev.SetServices(table(gwAddr))
	tr.n.dev.SetServices(table(meshAddr))
	for _, port := range []string{"4451", "4452", "4453"} {
		callers(t, tr.n.dev, meshAddr+":"+port)
	}
	for address, want := range map[string]string{serviceAt + ":445": meshAddr + ":4451 sees " + deviceAddr,
		"100.127.0.8:445": meshAddr + ":4452 sees " + deviceAddr, meshAddr + ":4451": meshAddr + ":4451 sees " + deviceAddr} {
		if got, err := said(tr.d.dev, address, 12*time.Second); err != nil || got != want {
			t.Errorf("%s: %q, %v", address, got, err)
		}
	}
	for what, address := range map[string]string{"a service the phone may not use": "100.127.0.9:445",
		"another port of one it may": serviceAt + ":4451", "an address of nobody": "100.127.0.10:445"} {
		if got, err := said(tr.d.dev, address, 3*time.Second); err == nil {
			t.Errorf("%s answers %q", what, got)
		}
	}
	// Taking the service away closes its address at once, on either side.
	tr.g.dev.SetServices(nil)
	if got, err := said(tr.d.dev, serviceAt+":445", 3*time.Second); err == nil {
		t.Errorf("a service that is gone answers %q", got)
	}
}

// A device of the mesh reaches a service itself, by the policy both ends hold for the device behind it.
func TestAMeshDeviceOpensAServiceByThePolicyOfItsDevice(t *testing.T) {
	user := func(port uint16) *acl.NetstackFilter {
		f := acl.NewNetstackFilter()
		f.UpdatePolicy(devicePolicy(otherAddr, []acl.CompiledFilterRule{rule(meshAddr, acl.ProtocolTCP, port, acl.ActionAccept)}, nil))
		return f
	}
	host := func(port uint16) *acl.NetstackFilter {
		f := acl.NewNetstackFilter()
		f.UpdatePolicy(devicePolicy(meshAddr, nil, []acl.CompiledFilterRule{rule(otherAddr, acl.ProtocolTCP, port, acl.ActionAccept)}))
		return f
	}
	for _, c := range []struct {
		name      string
		out, in   uint16
		reachable bool
	}{{"allowed", 4451, 4451, true}, {"refused by the sender", 80, 4451, false}, {"refused by the device", 4451, 80, false}} {
		t.Run(c.name, func(t *testing.T) {
			a := newTestNode(t, otherAddr+"/10", NewACLFilter(user(c.out)))
			b := newTestNode(t, meshAddr+"/10", NewACLFilter(host(c.in)))
			there := b.peerEntry()
			there.AllowedIPs = append(there.AllowedIPs, prefix32(serviceAt))
			if err := errors.Join(a.dev.SetPeers([]Peer{there}), b.dev.SetPeers([]Peer{a.peerEntry()})); err != nil {
				t.Fatal(err)
			}
			table := services(t, ServiceAddress{Proto: ProtoTCP, At: netip.MustParseAddrPort(serviceAt + ":445"), Node: netip.MustParseAddrPort(meshAddr + ":4451")})
			a.dev.SetServices(table(otherAddr))
			b.dev.SetServices(table(meshAddr))
			callers(t, b.dev, meshAddr+":4451")
			wait := 3 * time.Second
			if c.reachable {
				wait = 12 * time.Second
			}
			got, err := said(a.dev, serviceAt+":445", wait)
			if (err == nil) != c.reachable || c.reachable && got != meshAddr+":4451 sees "+otherAddr {
				t.Errorf("%q, %v", got, err)
			}
		})
	}
}

// A service is IPv4. A packet of IPv6 to the same number written in its way goes to nobody, and stays as it was.
func TestAnIPv6PacketIsNeverToAService(t *testing.T) {
	at, node := netip.MustParseAddrPort(serviceAt+":445"), netip.MustParseAddrPort(meshAddr+":4451")
	fake := newFakeTUN()
	f := newFilteredTUN(fake, nil)
	table := NewServiceTable([]ServiceAddress{{Proto: ProtoTCP, At: at, Node: node}, {Proto: ProtoUDP, At: netip.MustParseAddrPort("100.127.0.8:53"), Node: node},
		{Proto: ProtoTCP, At: netip.MustParseAddrPort("100.127.0.9:443"), Node: node, Page: "svc"}}, node.Addr())
	table.flows = newServiceFlows()
	f.services.Store(table)
	for _, to := range []struct {
		proto uint8
		at    string
		port  uint16
	}{{ProtoTCP, serviceAt, 445}, {ProtoUDP, "100.127.0.8", 53}, {ProtoTCP, "100.127.0.9", 443}} {
		mapped := netip.AddrFrom16(netip.MustParseAddr(to.at).As16())
		for class := range 256 {
			for n := 0; n < 40; n++ {
				b := make([]byte, 40+n)
				b[0], b[1], b[6], b[7] = 0x60|byte(class>>4), byte(class<<4), to.proto, 64
				binary.BigEndian.PutUint16(b[4:], uint16(n))
				src, dst := netip.MustParseAddr("fd7a:115c:a1e0::9").As16(), mapped.As16()
				copy(b[8:], src[:])
				copy(b[24:], dst[:])
				if n >= 4 {
					binary.BigEndian.PutUint16(b[42:], to.port)
				}
				was := bytes.Clone(b)
				if _, err := f.Write([][]byte{b}, 0); err != nil {
					t.Fatal(err)
				}
				table.answer(b)
				if !bytes.Equal(b, was) {
					t.Fatalf("traffic class %#x, %d bytes: the packet was changed", class, n)
				}
			}
		}
		if _, is := table.Address(mapped); is {
			t.Errorf("%s is a service", mapped)
		}
	}
	if readdress(make([]byte, 60), 16, 2, node) || readdress(append([]byte{0x6f}, make([]byte, 80)...), 16, 2, node) ||
		readdress(append([]byte{0x44}, make([]byte, 80)...), 16, 2, node) || readdress([]byte{0x4f, 0, 0}, 16, 2, node) {
		t.Error("what is no IPv4 packet was changed")
	}
}
