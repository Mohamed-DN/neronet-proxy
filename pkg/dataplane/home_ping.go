package dataplane

import (
	"context"
	"encoding/binary"
	"errors"
	"math/rand/v2"
	"net"
	"net/netip"
	"runtime"
	"sync"
	"time"

	"golang.org/x/net/icmp"

	"github.com/sovereign/proxy/v4/pkg/dns"
)

// Ping of a thing in a home network (ADR 0109).
//
// The device that leads to a home asks the thing itself and answers only once that did, so an answer means what it means
// at home. It asks from its own host without any right of its own: the system lets an ordinary program send an echo
// request and hear the answer to it, and nothing else. Who gets no answer learns nothing: a thing that is off, one that
// does not answer pings and one the sender may not use are all silent.

// echoKind is what an ICMPv4 packet is when it is part of a ping.
type echoKind uint8

const (
	echoNone echoKind = iota
	echoAsk
	echoAnswer
)

const echoHeaderLen = 8

// echoOf reads the kind from the part of a whole IPv4 packet behind its header.
func echoOf(proto uint8, payload []byte) echoKind {
	if proto != ProtoICMPv4 || len(payload) < echoHeaderLen || payload[1] != 0 {
		return echoNone
	}
	switch payload[0] {
	case icmpEchoRequest:
		return echoAsk
	case icmpEchoReply:
		return echoAnswer
	}
	return echoNone
}

const (
	// homePingWait is how long a thing may take. Every system stops waiting for an answer sooner.
	homePingWait = 4 * time.Second
	// maxHomePings is how many may wait at once, maxHomePingsFrom how many of one device.
	maxHomePings     = 64
	maxHomePingsFrom = 8
)

// homePings are the questions that wait for a thing at home.
type homePings struct {
	// ask sends one echo request to an address at home and returns once that answered. Tests set it.
	ask func(ctx context.Context, to netip.Addr, seq uint16, data []byte) error
	out func([]byte) bool

	mu   sync.Mutex
	all  int
	from map[netip.Addr]int
}

func newHomePings(out func([]byte) bool) *homePings {
	return &homePings{ask: askEcho, out: out, from: map[netip.Addr]int{}}
}

// pass asks the thing at to and answers the sender of raw in its name. may is asked before, by whoever calls this, and once
// more before the answer: meanwhile the sender can have lost the access.
func (h *homePings) pass(raw []byte, p Packet, to netip.Addr, may func() bool) {
	if !h.begin(p.Src) {
		return
	}
	head := int(raw[0]&0x0f) * 4
	message := append([]byte(nil), raw[head:binary.BigEndian.Uint16(raw[2:4])]...)
	go func() {
		defer h.end(p.Src)
		ctx, stop := context.WithTimeout(context.Background(), homePingWait)
		defer stop()
		if h.ask(ctx, to, binary.BigEndian.Uint16(message[6:8]), message[echoHeaderLen:]) != nil || !may() {
			return
		}
		h.out(echoAnswerTo(p, message))
	}()
}

func (h *homePings) begin(src netip.Addr) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.all >= maxHomePings || h.from[src] >= maxHomePingsFrom {
		return false
	}
	h.all++
	h.from[src]++
	return true
}

func (h *homePings) end(src netip.Addr) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.all--
	if h.from[src]--; h.from[src] == 0 {
		delete(h.from, src)
	}
}

// echoAnswerTo is the whole packet that answers the echo request message, which p brought.
func echoAnswerTo(p Packet, message []byte) []byte {
	b := make([]byte, ipv4MinHeaderLen, ipv4MinHeaderLen+len(message))
	b[0], b[6], b[8], b[9] = 0x45, 0x40, 64, ProtoICMPv4
	binary.BigEndian.PutUint16(b[2:], uint16(ipv4MinHeaderLen+len(message)))
	from, to := p.Dst.As4(), p.Src.As4()
	copy(b[12:], from[:])
	copy(b[16:], to[:])
	binary.BigEndian.PutUint16(b[10:], onesComplementChecksum(b))
	return append(b, buildICMPEcho(icmpEchoReply, binary.BigEndian.Uint16(message[4:]), binary.BigEndian.Uint16(message[6:]), message[echoHeaderLen:])...)
}

// echoSocket opens what an ordinary program may ping with. Windows has none for that: there the service of NeroNet has the
// right to the one that is for the system.
func echoSocket() (net.PacketConn, func(netip.Addr) net.Addr, error) {
	if runtime.GOOS == "windows" {
		c, err := icmp.ListenPacket("ip4:icmp", "0.0.0.0")
		return c, func(a netip.Addr) net.Addr { return &net.IPAddr{IP: a.AsSlice()} }, err
	}
	c, err := icmp.ListenPacket("udp4", "0.0.0.0")
	return c, func(a netip.Addr) net.Addr { return &net.UDPAddr{IP: a.AsSlice()} }, err
}

// CanPing says why this process cannot ping a thing at home, or nil.
func CanPing() error {
	c, _, err := echoSocket()
	if err != nil {
		return err
	}
	return c.Close()
}

func askEcho(ctx context.Context, to netip.Addr, seq uint16, data []byte) error {
	c, address, err := echoSocket()
	if err != nil {
		return err
	}
	defer func() { _ = c.Close() }()
	if end, ok := ctx.Deadline(); ok {
		_ = c.SetDeadline(end)
	}
	// Linux puts a number of its own in place of this one, and gives this socket only the answers to it.
	id := uint16(rand.Uint32())
	if _, err := c.WriteTo(buildICMPEcho(icmpEchoRequest, id, seq, data), address(to)); err != nil {
		return err
	}
	buf := make([]byte, echoHeaderLen+len(data)+ipv4MinHeaderLen)
	for {
		n, from, err := c.ReadFrom(buf)
		if err != nil {
			return err
		}
		if isEchoAnswer(buf[:n], seq, data) && addressOf(from) == to {
			return nil
		}
	}
}

func isEchoAnswer(b []byte, seq uint16, data []byte) bool {
	return len(b) == echoHeaderLen+len(data) && b[0] == icmpEchoReply && binary.BigEndian.Uint16(b[6:]) == seq && string(b[echoHeaderLen:]) == string(data)
}

func addressOf(a net.Addr) netip.Addr {
	var ip net.IP
	switch a := a.(type) {
	case *net.UDPAddr:
		ip = a.IP
	case *net.IPAddr:
		ip = a.IP
	}
	out, _ := netip.AddrFromSlice(ip)
	return out.Unmap()
}

// homePings is the one of both wrappers of a gateway (awg.go).
func (f *filteredTUN) homePings() *homePings {
	if r := f.route.Load(); r != nil {
		f = r.main
	}
	f.pingsOnce.Do(func() { f.pings = newHomePings(f.enqueueOriginated) })
	return f.pings
}

// pingHome passes on a ping of somebody who may use that part of a home this node carries.
func (f *filteredTUN) pingHome(raw []byte, p Packet, l *lanFlows) bool {
	var to netip.Addr
	may := func() bool {
		l.mu.Lock()
		defer l.mu.Unlock()
		at, ok := l.where(p)
		to = at.Addr()
		return ok
	}
	if !may() {
		return false
	}
	f.homePings().pass(raw, p, to, may)
	return true
}

// SetHomePings says which things at home this node may ping for a device behind it that may open a service there, by where
// the service answers at home. Nil means none.
func (d *Device) SetHomePings(offers func(netip.AddrPort) bool) {
	if offers == nil {
		d.filter.pingable.Store(nil)
		return
	}
	d.filter.pingable.Store(&offers)
}

var errNoPing = errors.New("dataplane: nothing at home to ping")

// pingService takes a ping of a device behind this node to a service that this node leads to, by the address of the service
// or the one it has at home. Any other packet it leaves alone.
func (f *filteredTUN) pingService(raw []byte, p Packet) bool {
	if p.Echo != echoAsk || !f.forward.Load().serves(p.Src) {
		return false
	}
	to, err := f.pingedThing(p)
	if err != nil {
		return false
	}
	f.homePings().pass(raw, p, to, func() bool {
		again, err := f.pingedThing(p)
		return err == nil && again == to
	})
	return true
}

// pingedThing is the machine at home that p is for, if its sender may open something there.
func (f *filteredTUN) pingedThing(p Packet) (netip.Addr, error) {
	main := f
	if r := f.route.Load(); r != nil {
		main = r.main
	}
	t, offers := main.services.Load(), main.pingable.Load()
	if t == nil || offers == nil {
		return netip.Addr{}, errNoPing
	}
	host := p.Dst
	if s, is := t.at[p.Dst]; is {
		host = s.Home.Addr()
	}
	may := f.nameVisibility(p.Src)
	for _, s := range t.hosts[host] {
		if t.near[s.At.Addr()] && (*offers)(s.Home) && may(s.Node.Addr(), &dns.Door{Protocol: "TCP", Port: s.Node.Port()}) {
			return host, nil
		}
	}
	return netip.Addr{}, errNoPing
}
