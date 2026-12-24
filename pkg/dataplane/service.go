package dataplane

import (
	"encoding/binary"
	"errors"
	"net/netip"
	"sync"
	"time"

	"github.com/sovereign/proxy/v4/pkg/flowtable"
)

// Addresses of services (ADR 0065).
//
// A service has an address of its own in the mesh, so two of them behind one device can both use the port people expect.
// Nothing decides anew who may use it: every policy is asked about the device and the port that really answer, and the
// packet passes or not as if it had been sent there. Only the device with the service changes a packet, and only its
// destination: the program goes on seeing which device calls.

// ServicePool is the part of the mesh's range that services get their addresses from. It is the end of LANPool.
var ServicePool = netip.MustParsePrefix("100.127.0.0/16")

// ServiceAddress is one service: where people open it, and where it really answers.
type ServiceAddress struct {
	Proto    uint8 // ProtoTCP or ProtoUDP
	At, Node netip.AddrPort
	// Page is the id of the service when its door answers at At and not its program (page.go).
	Page string
	// Home is where the thing answers in the home network, when phones may use that address away from home too (ADR 0067).
	Home netip.AddrPort
}

// ServiceTable is what a node knows of the addresses of services. It is immutable once installed; the flows are handed on.
//
// Services are IPv4. Addresses are compared as a packet has them, never unmapped: one of IPv6 with the same number in it is
// to nobody, and has nothing where these functions write.
type ServiceTable struct {
	at map[netip.Addr]ServiceAddress
	// here are those whose program runs on this node, by its port.
	here map[servicePort]ServiceAddress
	// near are the addresses of all that this node answers for, its pages too.
	near map[netip.Addr]bool
	// home are those that answer at their home address too, by that and by where they really answer.
	home, homeOf map[netip.AddrPort]ServiceAddress
	flows        *serviceFlows
}

var errService = errors.New("dataplane: a service answers at one port of its address, to whole packets")

type servicePort struct {
	proto uint8
	port  uint16
}

// NewServiceTable leaves out what is no service: an address outside the pool could cover a device. local are the
// addresses of this node.
func NewServiceTable(services []ServiceAddress, local ...netip.Addr) *ServiceTable {
	t := &ServiceTable{at: map[netip.Addr]ServiceAddress{}, here: map[servicePort]ServiceAddress{}, near: map[netip.Addr]bool{},
		home: map[netip.AddrPort]ServiceAddress{}, homeOf: map[netip.AddrPort]ServiceAddress{}}
	for _, s := range services {
		_, twice := t.at[s.At.Addr()]
		if twice || !ServicePool.Contains(s.At.Addr()) || !s.Node.Addr().Is4() || s.At.Port() == 0 || s.Node.Port() == 0 ||
			s.Proto != ProtoTCP && s.Proto != ProtoUDP {
			continue
		}
		t.at[s.At.Addr()] = s
		if _, twice := t.home[s.Home]; !twice && s.Proto == ProtoTCP && s.Home.Addr().Is4() && s.Home.Addr().IsPrivate() && s.Home.Port() != 0 {
			t.home[s.Home], t.homeOf[s.Node] = s, s
		}
		for _, a := range local {
			if a == s.Node.Addr() {
				t.near[s.At.Addr()] = true
			}
			if a == s.Node.Addr() && s.Page == "" {
				t.here[servicePort{s.Proto, s.Node.Port()}] = s
			}
		}
	}
	return t
}

// Len is how many services there are.
func (t *ServiceTable) Len() int {
	if t == nil {
		return 0
	}
	return len(t.at)
}

// Address is that of the service at an address, if there is one.
func (t *ServiceTable) Address(at netip.Addr) (ServiceAddress, bool) {
	if t == nil {
		return ServiceAddress{}, false
	}
	s, ok := t.at[at]
	return s, ok
}

// meant is the packet as the policies are asked about it, with the device and the port that really answer. ok is false for
// one that is to a service, or from one, and does not fit it: another port of its address is nothing.
func (t *ServiceTable) meant(p Packet) (Packet, bool) {
	if t == nil {
		return p, true
	}
	if s, to := t.at[p.Dst]; to {
		if !s.fits(p, p.DstPort) {
			return p, false
		}
		p.Dst, p.DstPort = s.Node.Addr(), s.Node.Port()
	}
	if s, from := t.at[p.Src]; from {
		if !s.fits(p, p.SrcPort) {
			return p, false
		}
		p.Src, p.SrcPort = s.Node.Addr(), s.Node.Port()
	}
	return p, true
}

// fits is whether p is whole, and of the service's protocol and port. The later parts of a packet name no port, and the
// first one cannot be changed without them.
func (s ServiceAddress) fits(p Packet, port uint16) bool {
	return p.Protocol == s.Proto && port == s.At.Port() && !p.Fragment && !p.First
}

// isHere is whether an address is that of a service on this node.
func (t *ServiceTable) isHere(a netip.Addr) bool {
	return t != nil && t.near[a]
}

// serviceFlow is a conversation of a program here. Which address the other end used is remembered, and nothing else: a
// port of a protocol belongs to one service.
type serviceFlow struct {
	client netip.AddrPort
	servicePort
}

// serviceFlowTTL is as long as the policy remembers a silent TCP connection (acl), serviceDatagramTTL the same for UDP.
const (
	serviceFlowTTL     = 3 * time.Hour
	serviceDatagramTTL = 2 * time.Minute
)

type serviceFlows struct {
	mu       sync.Mutex
	tcp, udp *flowtable.Table[serviceFlow]
	home     *flowtable.Table[homeFlow]
}

func newServiceFlows() *serviceFlows {
	return &serviceFlows{tcp: flowtable.New[serviceFlow](flowtable.DefaultMax), udp: flowtable.New[serviceFlow](flowtable.DefaultMax),
		home: flowtable.New[homeFlow](flowtable.DefaultMax)}
}

func (f *serviceFlows) of(proto uint8) (*flowtable.Table[serviceFlow], time.Duration) {
	if proto == ProtoTCP {
		return f.tcp, serviceFlowTTL
	}
	return f.udp, serviceDatagramTTL
}

// arrived notes how a packet that was let in came: to the service's address, or to the device's own.
func (t *ServiceTable) arrived(p Packet, asService bool) {
	port := servicePort{p.Protocol, p.DstPort}
	if _, is := t.here[port]; !is {
		return
	}
	key, now := serviceFlow{netip.AddrPortFrom(p.Src, p.SrcPort), port}, time.Now()
	t.flows.mu.Lock()
	defer t.flows.mu.Unlock()
	flows, ttl := t.flows.of(p.Protocol)
	if asService {
		flows.Put(key, key.client.Addr(), now, now.Add(ttl), 0)
	} else {
		flows.Delete(key)
	}
}

// answer gives a packet a program here sends the address it was asked at.
func (t *ServiceTable) answer(raw []byte) {
	p, ok := ParsePacket(raw)
	if !ok || p.Fragment || p.First {
		return
	}
	port := servicePort{p.Protocol, p.SrcPort}
	s, is := t.here[port]
	if !is || p.Src != s.Node.Addr() {
		return
	}
	key, now := serviceFlow{netip.AddrPortFrom(p.Dst, p.DstPort), port}, time.Now()
	t.flows.mu.Lock()
	flows, ttl := t.flows.of(p.Protocol)
	live := flows.Live(key, now)
	if live {
		flows.Put(key, key.client.Addr(), now, now.Add(ttl), 0)
	}
	t.flows.mu.Unlock()
	if live {
		readdress(raw, 12, 0, s.At)
	}
}

// deliver gives a packet to a service here the address its program listens on. False is for one that is to be dropped.
func (t *ServiceTable) deliver(raw []byte, p Packet) bool {
	_, fits := t.meant(p)
	return fits && readdress(raw, 16, 2, t.at[p.Dst].Node)
}

// homeFlow is a TCP connection of a phone to a service, by where the service really answers.
type homeFlow struct{ client, node netip.AddrPort }

// fromHome gives a packet of a phone to the home address of a service the one the service really has. Every policy is
// asked about that, so the home address opens nothing by itself. Any other packet stays as it is.
func (t *ServiceTable) fromHome(raw []byte, p Packet) bool {
	if t == nil || p.Protocol != ProtoTCP || p.Fragment || p.First {
		return false
	}
	s, is := t.home[netip.AddrPortFrom(p.Dst, p.DstPort)]
	return is && readdress(raw, 16, 2, s.Node)
}

// usedHome notes at which of its addresses a phone calls a service. p is the packet as the service gets it.
func (t *ServiceTable) usedHome(p Packet, atHome bool) {
	node := netip.AddrPortFrom(p.Dst, p.DstPort)
	if t == nil || p.Protocol != ProtoTCP {
		return
	}
	if _, is := t.homeOf[node]; !is {
		return
	}
	key, now := homeFlow{netip.AddrPortFrom(p.Src, p.SrcPort), node}, time.Now()
	t.flows.mu.Lock()
	defer t.flows.mu.Unlock()
	if atHome {
		t.flows.home.Put(key, p.Src, now, now.Add(serviceFlowTTL), 0)
	} else {
		t.flows.home.Delete(key)
	}
}

// answerHome gives a packet of a service to a phone the home address, if the phone called that.
func (t *ServiceTable) answerHome(raw []byte) {
	if t == nil || len(t.homeOf) == 0 {
		return
	}
	p, ok := ParsePacket(raw)
	if !ok || p.Protocol != ProtoTCP || p.Fragment || p.First {
		return
	}
	node := netip.AddrPortFrom(p.Src, p.SrcPort)
	s, is := t.homeOf[node]
	if !is {
		return
	}
	key, now := homeFlow{netip.AddrPortFrom(p.Dst, p.DstPort), node}, time.Now()
	t.flows.mu.Lock()
	live := t.flows.home.Live(key, now)
	if live {
		t.flows.home.Put(key, p.Dst, now, now.Add(serviceFlowTTL), 0)
	}
	t.flows.mu.Unlock()
	if live {
		readdress(raw, 12, 0, s.Home)
	}
}

// readdress replaces an address and a port of a whole IPv4 packet with TCP or UDP in it, and what the checksums say of
// them. Anything else, and a packet that ends before its checksum, is left alone and reported.
func readdress(raw []byte, addressAt, portAt int, to netip.AddrPort) bool {
	if len(raw) < ipv4MinHeaderLen || raw[0]>>4 != 4 {
		return false
	}
	head := int(raw[0]&0x0f) * 4
	if head < ipv4MinHeaderLen || head > len(raw) {
		return false
	}
	segment := raw[head:]
	sumAt := 16
	if raw[9] == ProtoUDP {
		sumAt = 6
	}
	if len(segment) < sumAt+2 {
		return false
	}
	sum := segment[sumAt : sumAt+2]
	if raw[9] == ProtoUDP && sum[0]|sum[1] == 0 {
		sum = nil // sent without one
	}
	replace := func(word []byte, with uint16, sums ...[]byte) {
		was := binary.BigEndian.Uint16(word)
		binary.BigEndian.PutUint16(word, with)
		for _, s := range sums {
			if s != nil {
				replaceInChecksum(s, was, with)
			}
		}
	}
	a := to.Addr().As4()
	for i := 0; i < 4; i += 2 {
		replace(raw[addressAt+i:addressAt+i+2], binary.BigEndian.Uint16(a[i:]), raw[10:12], sum)
	}
	replace(segment[portAt:portAt+2], to.Port(), sum)
	if raw[9] == ProtoUDP && sum != nil && sum[0]|sum[1] == 0 {
		sum[0], sum[1] = 0xff, 0xff // zero means none
	}
	return true
}

// serviceTable is the one table of both wrappers of a gateway (awg.go).
func (f *filteredTUN) serviceTable() *ServiceTable {
	if r := f.route.Load(); r != nil {
		return r.main.services.Load()
	}
	return f.services.Load()
}

// SetServices installs the addresses of the services this node, and the devices it serves, may open. Nil takes them away.
func (d *Device) SetServices(t *ServiceTable) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed {
		return
	}
	if t.Len() == 0 {
		d.filter.services.Store(nil)
		d.JudgePages()
		return
	}
	if before := d.filter.services.Load(); before != nil {
		t.flows = before.flows
	} else {
		t.flows = newServiceFlows()
	}
	d.filter.services.Store(t)
	d.JudgePages()
}
