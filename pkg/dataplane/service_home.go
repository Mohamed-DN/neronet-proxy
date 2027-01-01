package dataplane

import (
	"encoding/binary"
	"net/netip"
	"time"

	"github.com/sovereign/proxy/v4/pkg/dns"
)

// A service at its home address (ADR 0067).
//
// A thing of the home network keeps the address it has there for phones and computers with a store app, whose gateway this
// node is. Such a device gets there in two ways. By name: a name outside the mesh that leads to a home address is answered
// with an address of the mesh instead, which every profile has. Or by the home address itself, where a profile names it.
//
// The packet gets the address and the port of the device that leads to the thing before any policy is asked, so nothing is
// open here that is not open there.

// homeNameTTL is how long, in seconds, a device may keep the answer for a name that leads home: away from home it is
// another one than there.
const homeNameTTL = 30

// homeFlow is a TCP connection of a device behind this node to a service: where that really answers, and what was called.
type homeFlow struct{ client, node, called netip.AddrPort }

// addHome is the part of NewServiceTable for a service with a home address.
func (t *ServiceTable) addHome(s ServiceAddress) {
	if _, twice := t.home[s.Home]; twice || s.Proto != ProtoTCP || !s.Home.Addr().Is4() || !s.Home.Addr().IsPrivate() || s.Home.Port() == 0 {
		return
	}
	if _, twice := t.homeOf[s.Node]; twice {
		return // two addresses of one port: its answers would not tell which
	}
	t.home[s.Home], t.homeOf[s.Node] = s, s
	t.hosts[s.Home.Addr()] = append(t.hosts[s.Home.Addr()], s)
}

// meantHome is the service of a packet to a home address, or to the address in the mesh that a name gave for it: all the
// services of one machine at home are there, each at its own port, because a name says nothing of ports.
func (t *ServiceTable) meantHome(p Packet) (ServiceAddress, bool) {
	if t == nil || len(t.home) == 0 || p.Protocol != ProtoTCP || p.Fragment || p.First {
		return ServiceAddress{}, false
	}
	host := p.Dst
	if at, is := t.at[p.Dst]; is {
		if at.answersAt(p.DstPort) || t.home[at.Home].At != at.At {
			return ServiceAddress{}, false // its own port, by the way of every service, or none at home
		}
		host = at.Home.Addr()
	}
	s, is := t.home[netip.AddrPortFrom(host, p.DstPort)]
	return s, is
}

// fromHome gives a packet to a home address the one the service really has. Any other packet stays as it is.
func (t *ServiceTable) fromHome(raw []byte, p Packet) bool {
	s, is := t.meantHome(p)
	return is && readdress(raw, 16, 2, s.Node)
}

// noteCalled works out at which addresses each service at home can have been called, but for its own two.
func (t *ServiceTable) noteCalled() {
	for node, s := range t.homeOf {
		out := []netip.AddrPort{s.Home}
		for _, o := range t.hosts[s.Home.Addr()] {
			if a := netip.AddrPortFrom(o.At.Addr(), s.Home.Port()); a != s.At {
				out = append(out, a)
			}
		}
		t.called[node] = out
	}
}

// usedHome notes at which address a device called a service. p is the packet as the service gets it, called the home
// address or the one that stands for it, and none for a packet to the service's own or the device's.
func (t *ServiceTable) usedHome(p Packet, called netip.AddrPort) {
	if t == nil || p.Protocol != ProtoTCP {
		return
	}
	node := netip.AddrPortFrom(p.Dst, p.DstPort)
	if _, is := t.homeOf[node]; !is {
		return
	}
	key, now := homeFlow{netip.AddrPortFrom(p.Src, p.SrcPort), node, called}, time.Now()
	t.flows.mu.Lock()
	defer t.flows.mu.Unlock()
	if !called.IsValid() || !t.flows.home.Live(key, now) {
		for _, other := range t.called[node] {
			t.flows.home.Delete(homeFlow{key.client, node, other})
		}
	}
	if called.IsValid() {
		t.flows.home.Put(key, p.Src, now, now.Add(serviceFlowTTL), 0)
	}
}

// answerHome gives a packet of a service the address the device called.
func (t *ServiceTable) answerHome(raw []byte) {
	if t == nil || len(t.homeOf) == 0 {
		return
	}
	p, ok := ParsePacket(raw)
	if !ok || p.Protocol != ProtoTCP || p.Fragment || p.First {
		return
	}
	node, client, now := netip.AddrPortFrom(p.Src, p.SrcPort), netip.AddrPortFrom(p.Dst, p.DstPort), time.Now()
	if _, is := t.homeOf[node]; !is {
		return
	}
	t.flows.mu.Lock()
	defer t.flows.mu.Unlock()
	for _, called := range t.called[node] {
		key := homeFlow{client, node, called}
		if t.flows.home.Live(key, now) {
			t.flows.home.Put(key, p.Dst, now, now.Add(serviceFlowTTL), 0)
			readdress(raw, 12, 0, called)
			return
		}
	}
}

// away is the address in the mesh that stands for a home address, for a device that may open something there. One whose own
// port has a page is the last choice: that port is the door's.
func (t *ServiceTable) away(host netip.Addr, may dns.Visible) (netip.Addr, bool) {
	var best ServiceAddress
	for _, s := range t.hosts[host] {
		if !may(s.Node.Addr(), &dns.Door{Protocol: "TCP", Port: s.Node.Port()}) {
			continue
		}
		if !best.At.IsValid() || (s.Page == "") != (best.Page == "") && s.Page == "" || (s.Page == "") == (best.Page == "") && s.At.Addr().Less(best.At.Addr()) {
			best = s
		}
	}
	return best.At.Addr(), best.At.IsValid()
}

// awayFor is away for the device at an address, and finds nothing where there is no service.
func (f *filteredTUN) awayFor(src netip.Addr) func(netip.Addr) (netip.Addr, bool) {
	t, may := f.serviceTable(), f.nameVisibility(src)
	return func(a netip.Addr) (netip.Addr, bool) {
		if t == nil {
			return netip.Addr{}, false
		}
		return t.away(a, may)
	}
}

// homeNames changes what the resolver outside said to a device behind this node, where a name leads to a home address.
// It says only what the device may open, and leads nowhere else than the name does at home. ask puts another query to
// the same resolver. All other answers pass as they are.
func (f *filteredTUN) homeNames(query, answer []byte, src netip.Addr, ask func([]byte) ([]byte, error)) []byte {
	t := f.serviceTable()
	if t == nil || len(t.home) == 0 {
		return answer
	}
	find := f.awayFor(src)
	end, kind := dnsQuestion(query)
	switch kind {
	case dnsTypeA:
		answerAway(answer, find)
	case dnsTypeAAAA, dnsTypeHTTPS:
		// Either can name another address of the machine, which would lead past the mesh.
		if !anyRecord(answer, kind) {
			return answer
		}
		four := append([]byte(nil), query...)
		binary.BigEndian.PutUint16(four[end-4:], dnsTypeA)
		if other, err := ask(four); err == nil && answerAway(other, find) {
			return noRecords(query[:end])
		}
	}
	return answer
}

const (
	dnsTypeA     = 1
	dnsTypeCNAME = 5
	dnsTypeSOA   = 6
	dnsTypeAAAA  = 28
	dnsTypeHTTPS = 65
)

// skipName is the offset behind the name at i, or -1.
func skipName(b []byte, i int) int {
	for i >= 0 && i < len(b) {
		switch n := int(b[i]); {
		case n == 0:
			return i + 1
		case n >= 0xc0:
			if i+2 > len(b) {
				return -1
			}
			return i + 2
		case n >= 0x40:
			return -1
		default:
			i += 1 + n
		}
	}
	return -1
}

// dnsQuestion is where the only question of a query ends, and what it asks for. The kind is 0 for anything else.
func dnsQuestion(b []byte) (end int, kind uint16) {
	if len(b) < 12 || binary.BigEndian.Uint16(b[4:]) != 1 {
		return 0, 0
	}
	i := skipName(b, 12)
	if i < 0 || i+4 > len(b) || binary.BigEndian.Uint16(b[i+2:]) != 1 {
		return 0, 0
	}
	return i + 4, binary.BigEndian.Uint16(b[i:])
}

// eachRecord calls do with the time to live of each answer of one kind and with where its data is in b. Both can be
// changed in place.
func eachRecord(b []byte, kind uint16, do func(ttl []byte, from, to int)) {
	i, asked := dnsQuestion(b)
	if asked == 0 {
		return
	}
	for n := binary.BigEndian.Uint16(b[6:]); n > 0; n-- {
		if i = skipName(b, i); i < 0 || i+10 > len(b) {
			return
		}
		end := i + 10 + int(binary.BigEndian.Uint16(b[i+8:]))
		if end > len(b) {
			return
		}
		if binary.BigEndian.Uint16(b[i:]) == kind && binary.BigEndian.Uint16(b[i+2:]) == 1 {
			do(b[i+4:i+8], i+10, end)
		}
		i = end
	}
}

func anyRecord(b []byte, kind uint16) bool {
	found := false
	eachRecord(b, kind, func([]byte, int, int) { found = true })
	return found
}

// answerAway replaces the home addresses in an answer, in place, and says whether there was one.
func answerAway(b []byte, find func(netip.Addr) (netip.Addr, bool)) bool {
	changed := false
	eachRecord(b, dnsTypeA, func(ttl []byte, from, to int) {
		data := b[from:to]
		if len(data) != 4 {
			return
		}
		if to, is := find(netip.AddrFrom4([4]byte(data))); is {
			a := to.As4()
			copy(data, a[:])
			binary.BigEndian.PutUint32(ttl, min(binary.BigEndian.Uint32(ttl), homeNameTTL))
			changed = true
		}
	})
	if changed {
		b[3] &^= 0x20 // no longer what the resolver checked
	}
	return changed
}

// noRecords is the answer that a name has nothing of the kind asked for.
func noRecords(question []byte) []byte {
	out := append([]byte(nil), question...)
	out[2], out[3] = 0x80|question[2]&0x79, 0x80
	clear(out[6:12])
	return out
}
