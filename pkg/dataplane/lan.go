package dataplane

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"

	"gvisor.dev/gvisor/pkg/tcpip/stack"
	"gvisor.dev/gvisor/pkg/tcpip/transport/udp"
	"gvisor.dev/gvisor/pkg/waiter"

	"github.com/sovereign/proxy/v4/pkg/flowtable"
	"github.com/sovereign/proxy/v4/third_party/gvisor-tcp/gonet"
	"github.com/sovereign/proxy/v4/third_party/gvisor-tcp/tcp"
)

// Whole home networks (ADR 0061).
//
// Most homes use the same few address ranges, so a home network is never routed at its own addresses. The control plane
// gives each one a range of the mesh, of the same size, and the device that carries the network turns an address of it
// into the one at the same place at home. A device that may use five homes reaches all of them at once.
//
// The carrier dials from its own host, as an exit does (egress.go): no capability, no NAT table, and nothing at home
// can open a connection the other way. Who may use a network, and which parts of it a stored access rule closes, is
// decided where the traffic enters: at the gateway for a phone with a store app, at the device itself otherwise. The
// carrier decides it once more.

// LANPool is the part of the mesh's range that home networks get theirs from. No device has an address in it.
var LANPool = netip.MustParsePrefix("100.112.0.0/12")

// LANHome is a home network this node carries.
type LANHome struct {
	// Mapped is its range in the mesh, Real the one at home. Both have the same length.
	Mapped, Real netip.Prefix
	// Clients are the addresses that may use it, with the rules for each, in the mesh's addresses.
	Clients map[netip.Addr][]InternetRule
}

// LANAccess is a home network behind another node, for somebody who may use it.
type LANAccess struct {
	Mapped netip.Prefix
	Rules  []InternetRule
}

// LANTable is everything a node knows about home networks. It is immutable once installed; the flows are handed on.
type LANTable struct {
	Homes []LANHome
	// Devices are the networks elsewhere that each profile device of this gateway may use, by the device's address.
	Devices map[netip.Addr][]LANAccess
	// Own are those this node itself may use.
	Own []LANAccess
	// Refused says that an address at home is not to be reached whoever asks, as those of this machine are not.
	Refused func(netip.Addr) bool

	flows  *egressConntrack
	pieces *lanPieces
}

func (t *LANTable) empty() bool {
	return t == nil || len(t.Homes) == 0 && len(t.Devices) == 0 && len(t.Own) == 0
}

var errLAN = errors.New("dataplane: this home network, or this part of it, is not open to the sender")

func (t *LANTable) home(dst netip.Addr) *LANHome {
	for i := range t.Homes {
		if t.Homes[i].Mapped.Contains(dst) {
			return &t.Homes[i]
		}
	}
	return nil
}

// lanPieces remembers the UDP packets whose first part was let through, so that the rest of them follows: what a camera
// sends is often larger than the tunnel takes at once, and only the first part names the ports.
type lanPieces struct {
	mu   sync.Mutex
	open *flowtable.Table[lanPiece]
}

type lanPiece struct {
	src, dst netip.Addr
	part     uint16
}

const (
	// lanPieceTTL is longer than the parts of one packet are ever apart, and short enough for the number to be new.
	lanPieceTTL  = 5 * time.Second
	maxLANPieces = 8192
)

func newLANPieces() *lanPieces { return &lanPieces{open: flowtable.New[lanPiece](maxLANPieces)} }

// judge lets a later part of a packet follow its first one, and asks whole about everything else.
func (l *lanPieces) judge(p Packet, whole func() error) error {
	if p.Protocol != ProtoUDP || !p.Fragment && !p.First {
		return whole()
	}
	key, now := lanPiece{src: p.Src.Unmap(), dst: p.Dst.Unmap(), part: p.Part}, time.Now()
	if p.First {
		if err := whole(); err != nil {
			return err
		}
		l.mu.Lock()
		defer l.mu.Unlock()
		l.open.Put(key, key.src, now, now.Add(lanPieceTTL), 0)
		return nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.open.Live(key, now) {
		return errEgressFragment
	}
	return nil
}

// decide judges a packet towards the network. No rule for a client that is listed means yes: the list is the grant.
func decideLAN(rules []InternetRule, p Packet) error {
	if p.Fragment {
		return errEgressFragment
	}
	if p.Protocol != ProtoTCP && p.Protocol != ProtoUDP && p.Echo != echoAsk {
		return errEgressProto
	}
	// A ping has no port: a rule about one says nothing of it, one that closes everything closes it too.
	return firstInternetRule(rules, p)
}

func (h *LANHome) decide(p Packet) error {
	rules, ok := h.Clients[p.Src.Unmap()]
	if !ok {
		return errLAN
	}
	return decideLAN(rules, p)
}

// real is the address at home that stands behind one of the mapped range.
func (h *LANHome) real(mapped netip.Addr) netip.Addr {
	m, r := mapped.As4(), h.Real.Addr().As4()
	for i, bits := 0, h.Real.Bits(); i < 4; i++ {
		mask := byte(0xff)
		switch n := bits - i*8; {
		case n >= 8:
			mask = 0
		case n > 0:
			mask = 0xff >> n
		}
		r[i] |= m[i] & mask
	}
	return netip.AddrFrom4(r)
}

func accessTo(list []LANAccess, a netip.Addr) *LANAccess {
	for i := range list {
		if list[i].Mapped.Contains(a) {
			return &list[i]
		}
	}
	return nil
}

// shows says whether a profile device may learn that something of a home network exists: it may use at least a part of it.
func (t *LANTable) shows(src, target netip.Addr) bool {
	if t == nil {
		return false
	}
	var rules []InternetRule
	if h := t.home(target); h != nil {
		var ok bool
		if rules, ok = h.Clients[src]; !ok {
			return false
		}
	} else if a := accessTo(t.Devices[src], target); a != nil {
		rules = a.Rules
	} else {
		return false
	}
	for _, r := range rules {
		if !r.Prefix.Contains(target) {
			continue
		}
		if r.Accept {
			return true
		}
		if r.Proto == 0 && r.PortLo == 0 && r.PortHi == 65535 {
			return false
		}
	}
	return true
}

func reversed(p Packet) Packet {
	p.Src, p.Dst, p.SrcPort, p.DstPort = p.Dst, p.Src, p.DstPort, p.SrcPort
	switch p.Echo {
	case echoAsk:
		p.Echo = echoAnswer
	case echoAnswer:
		p.Echo = echoAsk
	}
	return p
}

// send judges a packet somebody sends to a home network elsewhere, and remembers its flow.
func (t *LANTable) send(a *LANAccess, p Packet) error {
	if err := decideLAN(a.Rules, p); err != nil {
		return err
	}
	t.flows.record(p, time.Now())
	return nil
}

// answers says whether p, from a home network, answers a flow that is still allowed. Nothing there opens one.
func (t *LANTable) answers(a *LANAccess, p Packet) error {
	now, asked := time.Now(), reversed(p)
	if !t.flows.isReply(p, now) {
		return errLAN
	}
	if err := decideLAN(a.Rules, asked); err != nil {
		return err
	}
	if p.Protocol == ProtoUDP {
		// A stream that nobody has to answer goes on for as long as the carrier keeps it.
		t.flows.record(asked, now)
	}
	return nil
}

// lanTable is the one table of both wrappers of a gateway (awg.go).
func (f *filteredTUN) lanTable() *LANTable {
	if r := f.route.Load(); r != nil {
		return r.main.lan.Load()
	}
	return f.lan.Load()
}

// lanWrite handles a decrypted packet to or from a home network, for this node as its carrier or as somebody's gateway.
// It reports whether it took it.
func (f *filteredTUN) lanWrite(raw []byte, p Packet, t *LANTable) bool {
	src, dst := p.Src.Unmap(), p.Dst.Unmap()
	if h := t.home(dst); h != nil {
		s := f.lanStack()
		if s == nil || t.pieces.judge(p, func() error { return h.decide(p) }) != nil {
			f.forwardDropped.Add(1)
			return true
		}
		if p.Echo == echoAsk {
			if !f.pingHome(raw, p, s.lan) {
				f.forwardDropped.Add(1)
			}
			return true
		}
		s.inject(raw)
		f.forwarded.Add(1)
		return true
	}
	var err error
	if a := accessTo(t.Devices[src], dst); a != nil {
		err = t.pieces.judge(p, func() error { return t.send(a, p) })
	} else if a := accessTo(t.Devices[dst], src); a != nil {
		err = t.pieces.judge(p, func() error { return t.answers(a, p) })
	} else {
		return false
	}
	if err == nil && f.enqueueRelay(raw) {
		f.forwarded.Add(1)
	} else {
		f.forwardDropped.Add(1)
	}
	return true
}

func (f *filteredTUN) lanStack() *egressStack {
	if r := f.route.Load(); r != nil {
		return r.main.lanDial.Load()
	}
	return f.lanDial.Load()
}

// lanOwn judges a packet between this node and a home network elsewhere. The policy names devices, so it has no word
// on these. taken is false for every other packet.
func (f *filteredTUN) lanOwn(p Packet, outbound bool) (taken bool, err error) {
	t := f.lanTable()
	if t == nil {
		return false, nil
	}
	if outbound {
		if a := accessTo(t.Own, p.Dst.Unmap()); a != nil {
			return true, t.pieces.judge(p, func() error { return t.send(a, p) })
		}
	} else if a := accessTo(t.Own, p.Src.Unmap()); a != nil {
		return true, t.pieces.judge(p, func() error { return t.answers(a, p) })
	}
	return false, nil
}

// SetLAN installs what this node knows about home networks, and ends the connections the new table does not allow.
// Nil or an empty table ends them all.
func (d *Device) SetLAN(t *LANTable) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed {
		return ErrClosed
	}
	f := d.filter
	if t.empty() {
		t = nil
	} else {
		t.flows = newEgressConntrack()
		// As long as the carrier keeps a connection nothing passes through.
		t.flows.tcpTTL = lanFlowIdle
		if before := f.lan.Load(); before != nil {
			t.flows = before.flows
		}
		// Not handed on: a new table may refuse whose parts these are.
		t.pieces = newLANPieces()
		if len(t.Homes) > 0 && f.lanDial.Load() == nil {
			s, err := newEgressStack(d.mtu, netip.AddrPort{}, f.enqueueOriginated)
			if err != nil {
				return fmt.Errorf("dataplane: userspace stack for home networks: %w", err)
			}
			s.lan = &lanFlows{dial: s.dial, open: map[*lanFlow]struct{}{}}
			go s.lan.watch(f.done)
			f.lanDial.Store(s)
		}
	}
	f.lan.Store(t)
	if s := f.lanDial.Load(); s != nil {
		s.lan.judge(t)
	}
	if t != nil {
		f.wakeIfDirect()
	}
	return nil
}

// --- The connections a carrier holds ---------------------------------------------

const (
	// maxLANFlows bounds the open connections of a carrier, maxLANFlowsFrom those of one device.
	maxLANFlows     = 4096
	maxLANFlowsFrom = 512
	// Of these, so many may be pairs of UDP ports: each holds room for the largest packet it has seen.
	maxLANPairs     = 1024
	maxLANPairsFrom = 256
	// lanFlowQuiet is how long a connection is quiet before its device may lose it to a new one of its own.
	lanFlowQuiet = time.Minute
	// lanFlowIdle ends a connection nothing passed through: whoever opened it may be long gone.
	lanFlowIdle = 2 * time.Hour
	// lanPairQuiet and lanPairIdle are the same for a pair of UDP ports, which nobody ever closes.
	lanPairQuiet = 10 * time.Second
	lanPairIdle  = egressUDPIdle
)

// lanFlow is one connection, or one pair of UDP ports, between a client and something at home.
type lanFlow struct {
	packet Packet // from the client, in the mesh's addresses
	last   atomic.Int64
	ctx    context.Context
	cancel context.CancelFunc
	ends   []io.Closer // guarded by the lock of lanFlows
}

func (c *lanFlow) touch()               { c.last.Store(time.Now().UnixNano()) }
func (c *lanFlow) quiet() time.Duration { return time.Since(time.Unix(0, c.last.Load())) }

type lanFlows struct {
	dial func(ctx context.Context, network, address string) (net.Conn, error)

	mu    sync.Mutex
	table *LANTable
	open  map[*lanFlow]struct{}
}

// where is the thing at home a packet is for, if its sender may reach it. Callers hold mu.
func (l *lanFlows) where(p Packet) (netip.AddrPort, bool) {
	if l.table == nil {
		return netip.AddrPort{}, false
	}
	h := l.table.home(p.Dst)
	if h == nil || h.decide(p) != nil {
		return netip.AddrPort{}, false
	}
	to := h.real(p.Dst)
	if inPrefixes(to, neverPrefixes) || l.table.Refused != nil && l.table.Refused(to) {
		return netip.AddrPort{}, false
	}
	return netip.AddrPortFrom(to, p.DstPort), true
}

// take gives a flow a place. It asks the table under the lock judge holds too, so a flow that a new table refuses is
// ended by one of the two.
func (l *lanFlows) take(id stack.TransportEndpointID, proto uint8) (*lanFlow, netip.AddrPort) {
	src, okSrc := netip.AddrFromSlice(id.RemoteAddress.AsSlice())
	dst, okDst := netip.AddrFromSlice(id.LocalAddress.AsSlice())
	if !okSrc || !okDst {
		return nil, netip.AddrPort{}
	}
	p := Packet{Version: 4, Protocol: proto, Src: src.Unmap(), Dst: dst.Unmap(), SrcPort: id.RemotePort, DstPort: id.LocalPort}
	l.mu.Lock()
	defer l.mu.Unlock()
	to, ok := l.where(p)
	if !ok {
		return nil, to
	}
	most, mostFrom, quiet := maxLANFlows, maxLANFlowsFrom, lanFlowQuiet
	if proto == ProtoUDP {
		most, mostFrom, quiet = maxLANPairs, maxLANPairsFrom, lanPairQuiet
	}
	held, all := 0, 0
	var quietest *lanFlow
	for c := range l.open {
		if c.packet.Protocol != proto {
			continue
		}
		all++
		if c.packet.Src != p.Src {
			continue
		}
		held++
		if quietest == nil || c.last.Load() < quietest.last.Load() {
			quietest = c
		}
	}
	if held >= mostFrom {
		if quietest.quiet() < quiet {
			return nil, to
		}
		l.endLocked(quietest)
		all--
	}
	if all >= most {
		return nil, to
	}
	c := &lanFlow{packet: p}
	c.ctx, c.cancel = context.WithCancel(context.Background())
	c.touch()
	l.open[c] = struct{}{}
	return c, to
}

// join adds one end to a flow. It closes it and says no when the flow was ended meanwhile.
func (l *lanFlows) join(c *lanFlow, end io.Closer) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if _, ok := l.open[c]; !ok {
		_ = end.Close()
		return false
	}
	c.ends = append(c.ends, end)
	return true
}

func (l *lanFlows) end(c *lanFlow) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.endLocked(c)
}

func (l *lanFlows) endLocked(c *lanFlow) {
	delete(l.open, c)
	c.cancel()
	for _, e := range c.ends {
		_ = e.Close()
	}
	c.ends = nil
}

// judge puts a table in force and ends what it does not allow.
func (l *lanFlows) judge(t *LANTable) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.table = t
	for c := range l.open {
		if _, ok := l.where(c.packet); !ok {
			l.endLocked(c)
		}
	}
}

// watch ends the connections nothing passes through any more, and all of them when the device closes.
func (l *lanFlows) watch(done <-chan struct{}) {
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for {
		select {
		case <-done:
			l.judge(nil)
			return
		case <-tick.C:
			l.mu.Lock()
			for c := range l.open {
				if c.quiet() > lanFlowIdle {
					l.endLocked(c)
				}
			}
			l.mu.Unlock()
		}
	}
}

// touching notes that something passed.
type touching struct {
	io.Reader
	flow *lanFlow
}

func (t touching) Read(b []byte) (int, error) {
	n, err := t.Reader.Read(b)
	if n > 0 {
		t.flow.touch()
	}
	return n, err
}

func (l *lanFlows) handleTCP(r *tcp.ForwarderRequest) {
	c, to := l.take(r.ID(), ProtoTCP)
	if c == nil {
		r.Complete(true)
		return
	}
	// As for an exit: what refuses at home refuses here too.
	ctx, cancel := context.WithTimeout(c.ctx, egressDialTimeout)
	thing, err := l.dial(ctx, "tcp", to.String())
	cancel()
	if err != nil || !l.join(c, thing) {
		r.Complete(true)
		l.end(c)
		return
	}
	var wq waiter.Queue
	ep, tcpErr := r.CreateEndpoint(&wq)
	if tcpErr != nil {
		r.Complete(true)
		l.end(c)
		return
	}
	r.Complete(false)
	client := gonet.NewTCPConn(&wq, ep)
	if !l.join(c, client) {
		return
	}
	go func() {
		defer l.end(c)
		var wg sync.WaitGroup
		wg.Go(func() { passOn(thing, touching{client, c}) })
		wg.Go(func() { passOn(client, touching{thing, c}) })
		wg.Wait()
	}()
}

// passOn copies until src has said everything, and says so to dst.
func passOn(dst io.Writer, src io.Reader) {
	_, err := io.Copy(dst, src)
	if h, ok := dst.(interface{ CloseWrite() error }); ok && err == nil {
		_ = h.CloseWrite()
	} else if c, ok := dst.(io.Closer); ok {
		_ = c.Close()
	}
}

func (l *lanFlows) handleUDP(r *udp.ForwarderRequest) bool {
	c, to := l.take(r.ID(), ProtoUDP)
	if c == nil {
		return false
	}
	var wq waiter.Queue
	ep, err := r.CreateEndpoint(&wq)
	if err != nil {
		l.end(c)
		return false
	}
	client := gonet.NewUDPConn(&wq, ep)
	if !l.join(c, client) {
		return true
	}
	go func() {
		defer l.end(c)
		ctx, cancel := context.WithTimeout(c.ctx, egressDialTimeout)
		thing, err := l.dial(ctx, "udp", to.String())
		cancel()
		if err != nil || !l.join(c, thing) {
			return
		}
		c.pipeUDP(client, thing, lanPairIdle)
	}()
	return true
}

const (
	// usualDatagram is the room a pair of ports starts with, largestDatagram what it gets when a packet did not fit.
	// That packet is lost, as one on the way would be.
	usualDatagram   = 8 << 10
	largestDatagram = 1 << 16
)

// pipeUDP passes packets both ways until neither side has sent anything for idle. One side may be silent much longer:
// a camera sends its pictures and hears nothing.
func (c *lanFlow) pipeUDP(client, thing net.Conn, idle time.Duration) {
	one := func(dst, src net.Conn) {
		defer func() { _ = client.Close(); _ = thing.Close() }()
		buf := make([]byte, usualDatagram)
		for {
			_ = src.SetReadDeadline(time.Now().Add(max(idle-c.quiet(), time.Millisecond)))
			n, err := src.Read(buf)
			var late net.Error
			switch {
			case n == len(buf) && n < largestDatagram:
				// Windows says this with an error too.
				c.touch()
				buf = make([]byte, largestDatagram)
				continue
			case err == nil:
				c.touch()
			case errors.As(err, &late) && late.Timeout() && c.quiet() < idle:
				continue
			default:
				return
			}
			if _, err := dst.Write(buf[:n]); err != nil {
				return
			}
		}
	}
	var wg sync.WaitGroup
	wg.Go(func() { one(thing, client) })
	wg.Go(func() { one(client, thing) })
	wg.Wait()
}
