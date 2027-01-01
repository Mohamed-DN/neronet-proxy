package dataplane

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"golang.zx2c4.com/wireguard/tun"

	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/dataplane/daita"
)

// IP protocol numbers this package understands. Anything else is carried with
// zero ports and left to the filter to decide on.
const (
	ProtoICMPv4 uint8 = 1
	ProtoTCP    uint8 = 6
	ProtoUDP    uint8 = 17
	ProtoICMPv6 uint8 = 58
)

// Packet is the part of an IP packet an access decision is made on.
type Packet struct {
	Version  uint8
	Protocol uint8
	Src      netip.Addr
	Dst      netip.Addr
	SrcPort  uint16
	DstPort  uint16
	// Fragment is true for a non-first IP fragment, where the transport header is
	// absent and the ports are therefore unknown.
	Fragment bool
	// Part is the number an IPv4 packet that was cut has in common with its other parts. First says that this is the
	// one with the ports.
	Part  uint16
	First bool
	// TCPFlags are the flags of a TCP packet, zero if its header is not all there.
	TCPFlags acl.TCPFlags
	// Echo says that a whole IPv4 packet is a ping, or the answer to one.
	Echo echoKind
}

func (p Packet) String() string {
	return fmt.Sprintf("%s:%d -> %s:%d proto %d", p.Src, p.SrcPort, p.Dst, p.DstPort, p.Protocol)
}

// PacketFilter decides what crosses the tunnel.
//
// It sits on both sides on purpose: the architecture puts the authoritative check on
// the receiving node, on packets that have already been decrypted, and repeats it on
// the sender so a node with a stale or tampered policy still cannot emit traffic it
// is not entitled to.
//
// A non-nil error drops the packet. The error is counted and, for the inbound
// direction, never sent back to the peer: a filter that answered would tell an
// unauthorised caller which peers and ports exist.
type PacketFilter interface {
	// Outbound is called on a packet leaving this node, before encryption.
	// Returning a non-nil error drops the packet.
	Outbound(p Packet) error
	// Inbound is called on a decrypted packet from a peer, before the local stack
	// sees it.
	Inbound(p Packet) error
}

// FilterStats counts what was dropped. Every number is a count of real packets;
// none of them is estimated.
type FilterStats struct {
	OutboundDropped  uint64
	InboundDropped   uint64
	MalformedDropped uint64
	DummyDropped     uint64
	// Forwarded counts packets a profile gateway relayed between a profile device and
	// the mesh (ADR 0029); ForwardDropped those it refused to relay.
	Forwarded      uint64
	ForwardDropped uint64
	// Egressed counts packets a client of this node's exit sent towards the internet
	// that were let out (locally or to the mesh exit); EgressDropped those refused by
	// the exit checks (ADR 0032).
	Egressed      uint64
	EgressDropped uint64
}

func (s *FilterStats) add(o FilterStats) {
	s.OutboundDropped += o.OutboundDropped
	s.InboundDropped += o.InboundDropped
	s.MalformedDropped += o.MalformedDropped
	s.DummyDropped += o.DummyDropped
	s.Forwarded += o.Forwarded
	s.ForwardDropped += o.ForwardDropped
	s.Egressed += o.Egressed
	s.EgressDropped += o.EgressDropped
}

// filteredTUN wraps the tun.Device so every packet crossing the tunnel passes the
// filter. Both modes get enforcement from the same code because both go through a
// tun.Device: this is the one point where the plaintext of every direction is
// visible in one place.
type filteredTUN struct {
	tun.Device
	filter      PacketFilter
	daitaShaper *daita.Shaper

	outboundDropped  atomic.Uint64
	inboundDropped   atomic.Uint64
	malformedDropped atomic.Uint64
	dummyDropped     atomic.Uint64

	closeOnce sync.Once
	closeErr  error

	// writeMu orders writes against Close. A write holds it for reading while it
	// hands packets to the backend; Close takes it for writing, so it waits for any
	// write in flight and every later write sees closed. Without it wireguard-go's
	// receive path could write into a backend Close was tearing down, which the
	// race detector reports and which can end in a send on a closed channel.
	writeMu sync.RWMutex
	closed  bool

	// Profile gateway forwarding (forward.go). forward is nil on every node that
	// serves no profile device, and then none of the fields below is used.
	forward        atomic.Pointer[ForwardTable]
	local          []netip.Addr
	fwdQueue       chan *[]byte
	forwarded      atomic.Uint64
	forwardDropped atomic.Uint64

	// Exit (egress.go). egress is nil on every node that serves no exit client.
	egress        atomic.Pointer[EgressTable]
	egressStack   atomic.Pointer[egressStack]
	egressed      atomic.Uint64
	egressDropped atomic.Uint64

	// Home networks (lan.go). lan is nil on a node that has nothing to do with any, lanDial until it carries one.
	lan     atomic.Pointer[LANTable]
	lanDial atomic.Pointer[egressStack]
	// Pings of things at home (home_ping.go). pingable is nil where no service leads to one.
	pingsOnce sync.Once
	pings     *homePings
	pingable  atomic.Pointer[func(netip.AddrPort) bool]

	// Addresses of services (service.go). Nil on a node that knows of none.
	services atomic.Pointer[ServiceTable]
	// pages is where connections to web pages end on a node with a door (page.go).
	pages atomic.Pointer[egressStack]
	// entrances are the devices that pass on visitors from the internet (page.go). Nil on a node that has none.
	entrances atomic.Pointer[map[netip.Addr]bool]

	// Mesh names (meshdns.go). meshDNS is nil unless the gateway serves them.
	meshDNS atomic.Pointer[MeshDNS]

	// Decoys (decoy.go). Nil on a node that has none.
	decoys atomic.Pointer[Decoys]
	// peers holds the addresses a peer was given by themselves, not as part of a network (SetPeers).
	peers atomic.Pointer[map[netip.Addr]bool]

	// route is non-nil only on a gateway that runs an AmneziaWG device (awg.go): it holds
	// both wrappers and says which one a relayed packet goes to.
	route atomic.Pointer[relayRoute]

	// virt maps the addresses of the gateway's virtual devices to their queues
	// (virtdev.go). Only the first wrapper uses it.
	virt atomic.Pointer[map[netip.Addr]*filteredTUN]

	// The reader switch. Until forwarding is first switched on, Read reads the
	// backend directly, exactly as before. From then on a pump goroutine reads the
	// backend and Read serves whichever of the pump and the forwarding queue has a
	// packet first: a blocking read of the local stack alone would leave forwarded
	// packets waiting for the gateway itself to send something.
	pumping atomic.Bool
	pumpCh  chan pumpBatch
	pumpAck chan struct{}
	done    chan struct{}

	// wake makes the local stack emit one recognisable datagram, which ends a direct
	// read that is blocked when forwarding is switched on. It is dropped in Read and
	// never reaches wireguard-go.
	wake      func()
	wakeDst   netip.AddrPort
	wakeToken [16]byte
	lastWake  atomic.Int64

	// wakeMu orders wakes against Close: once wakesEnded is set no wake starts, so wakes can only
	// count down and Close can wait for it.
	wakeMu     sync.Mutex
	wakesEnded bool
	inFlight   int
	wakes      sync.WaitGroup
}

type pumpBatch struct {
	bufs  [][]byte
	sizes []int
	n     int
	err   error
}

// Close is idempotent. The underlying gVisor device closes channels without
// guarding against a second call, and both wireguard-go's shutdown and the owner of
// the device reach it, so an unguarded Close panics at every teardown.
func (f *filteredTUN) Close() error {
	f.closeOnce.Do(func() {
		f.writeMu.Lock()
		f.closed = true
		f.writeMu.Unlock()
		close(f.done)
		if es := f.egressStack.Load(); es != nil {
			es.close()
		}
		if s := f.pages.Load(); s != nil {
			s.close()
		}
		if s := f.lanDial.Load(); s != nil {
			s.close()
		}
		f.endWakes()
		f.closeErr = f.Device.Close()
	})
	return f.closeErr
}

func newFilteredTUN(dev tun.Device, filter PacketFilter, shaper ...*daita.Shaper) *filteredTUN {
	var s *daita.Shaper
	if len(shaper) > 0 {
		s = shaper[0]
	}
	return &filteredTUN{
		Device:      dev,
		filter:      filter,
		daitaShaper: s,
		fwdQueue:    make(chan *[]byte, forwardQueueLen),
		pumpCh:      make(chan pumpBatch),
		pumpAck:     make(chan struct{}),
		done:        make(chan struct{}),
	}
}

func (f *filteredTUN) stats() FilterStats {
	return FilterStats{
		OutboundDropped:  f.outboundDropped.Load(),
		InboundDropped:   f.inboundDropped.Load(),
		MalformedDropped: f.malformedDropped.Load(),
		DummyDropped:     f.dummyDropped.Load(),
		Forwarded:        f.forwarded.Load(),
		ForwardDropped:   f.forwardDropped.Load(),
		Egressed:         f.egressed.Load(),
		EgressDropped:    f.egressDropped.Load(),
	}
}

// Read hands wireguard-go the packets the local stack wants to send. Packets the
// filter rejects are removed before wireguard-go can see them, so a denied flow is
// never encrypted and never reaches the wire.
//
// Rejected packets are compacted out by copying the surviving ones down rather than
// by swapping slice entries: wireguard-go pairs each buffer with a queue element by
// index, and reordering the buffers would make an element point into another
// element's memory.
func (f *filteredTUN) Read(bufs [][]byte, sizes []int, offset int) (int, error) {
	if f.pumping.Load() {
		return f.readMerged(bufs, sizes, offset)
	}
	n, err := f.Device.Read(bufs, sizes, offset)
	kept := f.keepOutbound(bufs, sizes, offset, n)
	if err == nil && f.relaying() && len(bufs) > 0 {
		// Only this goroutine reads, so the switch needs no lock: from the next call on
		// the pump is the only reader of the backend.
		f.pumping.Store(true)
		go f.pump(len(bufs), len(bufs[0]), offset)
	}
	return kept, err
}

// keepOutbound applies the sender-side filter to the n packets the local stack
// produced and compacts the survivors to the front.
func (f *filteredTUN) keepOutbound(bufs [][]byte, sizes []int, offset, n int) int {
	if n == 0 {
		return 0
	}

	kept := 0
	for i := 0; i < n; i++ {
		raw := bufs[i][offset : offset+sizes[i]]
		if f.isWake(raw) {
			continue
		}
		if f.filter != nil && !f.allow(raw, true) {
			continue
		}
		f.clampSegments(raw)
		if t := f.serviceTable(); t != nil {
			t.answer(raw)
			t.answerHome(raw)
		}
		if f.divertToVirt(raw) {
			continue
		}
		if f.divertToAWG(raw) {
			continue
		}
		if f.daitaShaper != nil {
			padded := f.daitaShaper.NormalizePacketSize(raw)
			if len(padded) <= len(bufs[i][offset:]) {
				copy(bufs[i][offset:], padded)
				sizes[i] = len(padded)
				raw = bufs[i][offset : offset+sizes[i]]
			}
		}
		if kept != i {
			copy(bufs[kept][offset:], raw)
			sizes[kept] = sizes[i]
		}
		kept++
	}
	return kept
}

// readMerged serves the pump and the forwarding queue, whichever is ready first.
func (f *filteredTUN) readMerged(bufs [][]byte, sizes []int, offset int) (int, error) {
	select {
	case b := <-f.pumpCh:
		n := 0
		for i := 0; i < b.n && i < len(bufs); i++ {
			sizes[i] = copy(bufs[i][offset:], b.bufs[i][offset:offset+b.sizes[i]])
			n++
		}
		err := b.err
		select {
		case f.pumpAck <- struct{}{}:
		case <-f.done:
		}
		return f.keepOutbound(bufs, sizes, offset, n), err
	case bp := <-f.fwdQueue:
		n := 0
		for {
			pkt := *bp
			if len(pkt) <= len(bufs[n])-offset {
				sizes[n] = copy(bufs[n][offset:], pkt)
				n++
			} else {
				f.forwardDropped.Add(1)
			}
			forwardBufPool.Put(bp)
			if n == len(bufs) {
				return n, nil
			}
			select {
			case bp = <-f.fwdQueue:
			default:
				return n, nil
			}
		}
	case <-f.done:
		return 0, os.ErrClosed
	}
}

// pump reads the backend into its own buffers and hands each batch to readMerged,
// waiting until it has been copied out before reading again.
func (f *filteredTUN) pump(batch, bufLen, offset int) {
	bufs := make([][]byte, batch)
	for i := range bufs {
		bufs[i] = make([]byte, bufLen)
	}
	sizes := make([]int, batch)
	for {
		n, err := f.Device.Read(bufs, sizes, offset)
		select {
		case f.pumpCh <- pumpBatch{bufs: bufs, sizes: sizes, n: n, err: err}:
		case <-f.done:
			return
		}
		select {
		case <-f.pumpAck:
		case <-f.done:
			return
		}
		if err != nil && !errors.Is(err, tun.ErrTooManySegments) {
			return
		}
	}
}

// relaying reports whether this node relays anything it did not originate: profile
// devices' packets (forwarding) or exit clients' packets and their replies (egress).
// The answers of its decoys leave through the same queue.
func (f *filteredTUN) relaying() bool {
	return f.forward.Load() != nil || f.egress.Load() != nil || f.decoys.Load() != nil || f.lan.Load() != nil || f.pages.Load() != nil
}

// relay forwards one decrypted packet that belongs to a profile device flow and is
// not addressed to this node.
func (f *filteredTUN) relay(raw []byte, pkt Packet, t *ForwardTable, services *ServiceTable, called netip.AddrPort) {
	if err := t.Decide(pkt); err != nil {
		f.forwardDropped.Add(1)
		return
	}
	if t.serves(pkt.Src) {
		services.usedHome(pkt, called)
	}
	services.answerHome(raw)
	if f.enqueueRelay(raw) {
		f.forwarded.Add(1)
	} else {
		f.forwardDropped.Add(1)
	}
}

// enqueueRelay copies a packet routed through this node, lowers its TTL and queues it
// for wireguard-go to encrypt towards whichever peer holds the destination.
func (f *filteredTUN) enqueueRelay(raw []byte) bool {
	bp := forwardBufPool.Get().(*[]byte)
	buf := append((*bp)[:0], raw...)
	*bp = buf
	if err := decrementTTL(buf); err != nil {
		forwardBufPool.Put(bp)
		return false
	}
	return f.routed(buf).enqueue(bp)
}

// enqueueOriginated queues a packet this node's exit stack sent to a client. It was
// built here, so its TTL is not lowered.
func (f *filteredTUN) enqueueOriginated(raw []byte) bool {
	bp := forwardBufPool.Get().(*[]byte)
	*bp = append((*bp)[:0], raw...)
	f.clampSegments(*bp)
	return f.routed(*bp).enqueue(bp)
}

func (f *filteredTUN) enqueue(bp *[]byte) bool {
	select {
	case f.fwdQueue <- bp:
		f.wakeIfDirect()
		return true
	default:
		forwardBufPool.Put(bp)
		return false
	}
}

// egressWrite handles a decrypted packet on the exit path and reports whether it took
// it: an internet-bound packet from an exit client, or a mesh exit's reply to one.
// Anything else is left to the paths that existed before exits.
func (f *filteredTUN) egressWrite(raw []byte, pkt Packet, t *EgressTable) bool {
	if c, ok := t.clients[pkt.Src.Unmap()]; ok && !f.isLocal(pkt.Dst) && t.isInternet(pkt.Dst) {
		if err := f.egressOut(raw, pkt, c, t); err != nil {
			f.egressDropped.Add(1)
		} else {
			f.egressed.Add(1)
		}
		return true
	}
	if c, ok := t.clients[pkt.Dst.Unmap()]; ok && c.Via == EgressMesh && t.isInternet(pkt.Src) &&
		c.answers(pkt, t.ct, time.Now()) {
		if f.enqueueRelay(raw) {
			f.forwarded.Add(1)
		} else {
			f.forwardDropped.Add(1)
		}
		return true
	}
	return false
}

func (f *filteredTUN) egressOut(raw []byte, pkt Packet, c *EgressClient, t *EgressTable) error {
	if err := c.Decide(pkt); err != nil {
		return err
	}
	switch c.Via {
	case EgressLocal:
		es := f.egressStack.Load()
		if es == nil {
			return errEgressNoStack
		}
		es.inject(raw)
		return nil
	case EgressMesh:
		t.ct.record(pkt, time.Now())
		if !f.enqueueRelay(raw) {
			return errEgressQueueFull
		}
		return nil
	default:
		return errEgressNoExit
	}
}

func (f *filteredTUN) isLocal(a netip.Addr) bool {
	a = a.Unmap()
	for _, l := range f.local {
		if l == a {
			return true
		}
	}
	return false
}

// wakeIfDirect ends a direct read that may be blocked, at most every 20ms.
func (f *filteredTUN) wakeIfDirect() {
	if f.pumping.Load() || f.wake == nil || f.isClosing() {
		return
	}
	now := time.Now().UnixNano()
	last := f.lastWake.Load()
	if now-last < int64(20*time.Millisecond) || !f.lastWake.CompareAndSwap(last, now) {
		return
	}
	// Not inline: the netstack hands a sent packet to the reader over an unbuffered
	// channel, and this may run on wireguard-go's receive path.
	if f.beginWake() {
		go f.runWake()
	}
}

// beginWake counts a wake as in flight, unless the device is closing.
func (f *filteredTUN) beginWake() bool {
	f.wakeMu.Lock()
	defer f.wakeMu.Unlock()
	if f.wakesEnded {
		return false
	}
	f.inFlight++
	f.wakes.Add(1)
	return true
}

// endWakes lets no further wake start and waits for the ones in flight, so the backend is never closed
// under a wake that is handing its datagram over. That handover is an unbuffered channel and the reader
// may already have left (wireguard-go closes the device first), so the backend is read and discarded
// meanwhile; the discarding read ends when the backend closes. A wake that does not end in time is left
// behind: runWake contains whatever it then runs into.
func (f *filteredTUN) endWakes() {
	f.wakeMu.Lock()
	f.wakesEnded = true
	waiting := f.inFlight > 0
	f.wakeMu.Unlock()
	if !waiting {
		return
	}
	ended := make(chan struct{})
	go func() {
		f.wakes.Wait()
		close(ended)
	}()
	go func() {
		buf := [][]byte{make([]byte, 65535+128)}
		sizes := []int{0}
		for {
			if _, err := f.Device.Read(buf, sizes, 64); err != nil {
				return
			}
			select {
			case <-ended:
				return
			default:
			}
		}
	}()
	select {
	case <-ended:
	case <-time.After(wakeDrainTimeout):
	}
}

// runWake sends one wake datagram. Close waits for it (endWakes); the panic is contained all the same,
// because one here would end the whole process for what is only a nudge to a blocked read.
func (f *filteredTUN) runWake() {
	defer func() {
		_ = recover()
		f.wakeMu.Lock()
		f.inFlight--
		f.wakeMu.Unlock()
		f.wakes.Done()
	}()
	if f.isClosing() {
		return
	}
	f.wake()
}

// wakeDrainTimeout bounds how long Close waits for wakes in flight.
const wakeDrainTimeout = 2 * time.Second

// isClosing reports whether Close has started.
func (f *filteredTUN) isClosing() bool {
	select {
	case <-f.done:
		return true
	default:
		return false
	}
}

// isWake recognises the datagram wake sends: UDP to wakeDst carrying wakeToken.
func (f *filteredTUN) isWake(raw []byte) bool {
	if f.wake == nil || !f.wakeDst.IsValid() || len(raw) < 1 {
		return false
	}
	var payload []byte
	switch raw[0] >> 4 {
	case 4:
		if len(raw) < ipv4MinHeaderLen || raw[9] != ProtoUDP {
			return false
		}
		ihl := int(raw[0]&0x0f) * 4
		if len(raw) < ihl+8 {
			return false
		}
		dst, _ := netip.AddrFromSlice(raw[16:20])
		if dst != f.wakeDst.Addr() || binary.BigEndian.Uint16(raw[ihl+2:ihl+4]) != f.wakeDst.Port() {
			return false
		}
		payload = raw[ihl+8:]
	case 6:
		if len(raw) < ipv6HeaderLen+8 || raw[6] != ProtoUDP {
			return false
		}
		dst, _ := netip.AddrFromSlice(raw[24:40])
		if dst != f.wakeDst.Addr() || binary.BigEndian.Uint16(raw[42:44]) != f.wakeDst.Port() {
			return false
		}
		payload = raw[48:]
	default:
		return false
	}
	return bytes.Equal(payload, f.wakeToken[:])
}

// Write delivers decrypted packets to the local stack. Rejected packets are left
// out of the slice handed downwards; the caller's slice is not modified, because it
// owns the buffers behind it.
func (f *filteredTUN) Write(bufs [][]byte, offset int) (int, error) {
	f.writeMu.RLock()
	defer f.writeMu.RUnlock()
	if f.closed {
		return 0, os.ErrClosed
	}

	if len(bufs) == 0 {
		return f.Device.Write(bufs, offset)
	}

	allowed := bufs
	filtering := false
	// The first rejected packet is where the caller's slice stops being usable as
	// is, so the copy is made then and not before.
	startFiltering := func(i int) {
		if !filtering {
			filtering = true
			allowed = make([][]byte, 0, len(bufs))
			allowed = append(allowed, bufs[:i]...)
		}
	}

	for i, b := range bufs {
		if offset > len(b) {
			f.malformedDropped.Add(1)
			startFiltering(i)
			continue
		}
		raw := b[offset:]
		if daita.IsDummyPacket(raw) {
			f.dummyDropped.Add(1)
			startFiltering(i)
			continue
		}
		f.clampSegments(raw)
		if f.entranceWrite(raw) {
			startFiltering(i)
			continue
		}
		if f.meshDNS.Load() != nil {
			if pkt, ok := ParsePacket(raw); ok && f.meshDNSWrite(raw, pkt) {
				startFiltering(i)
				continue
			}
		}
		if t := f.lanTable(); t != nil {
			if pkt, ok := ParsePacket(raw); ok && f.lanWrite(raw, pkt, t) {
				startFiltering(i)
				continue
			}
		}
		asService, called := false, netip.AddrPort{}
		services := f.serviceTable()
		if services != nil {
			pkt, ok := ParsePacket(raw)
			// Only devices behind this node: any other has the names of the mesh (ADR 0067).
			if ok && f.forward.Load().serves(pkt.Src) && services.fromHome(raw, pkt) {
				called = netip.AddrPortFrom(pkt.Dst, pkt.DstPort)
				pkt, ok = ParsePacket(raw)
			}
			if ok && (f.pingService(raw, pkt) || f.pageWrite(raw, pkt, services)) {
				startFiltering(i)
				continue
			}
			if ok && services.isHere(pkt.Dst) {
				if !services.deliver(raw, pkt) {
					f.inboundDropped.Add(1)
					startFiltering(i)
					continue
				}
				// From here on it is a packet to this node like any other.
				asService = true
			}
		}
		if t := f.egress.Load(); t != nil {
			if pkt, ok := ParsePacket(raw); ok && f.egressWrite(raw, pkt, t) {
				startFiltering(i)
				continue
			}
		}
		if t := f.forward.Load(); t != nil {
			if pkt, ok := ParsePacket(raw); ok && t.involves(pkt) && !f.isLocal(pkt.Dst) {
				if pkt, ok = services.meant(pkt); ok {
					f.relay(raw, pkt, t, services, called)
				} else {
					f.forwardDropped.Add(1)
				}
				startFiltering(i)
				continue
			}
		}
		if d := f.decoys.Load(); d != nil && f.decoyWrite(raw, d) {
			startFiltering(i)
			continue
		}
		if f.filter != nil && !f.allow(raw, false) {
			startFiltering(i)
			continue
		}
		if services != nil {
			if pkt, ok := ParsePacket(raw); ok {
				services.arrived(pkt, asService)
				services.usedHome(pkt, called)
			}
		}
		if filtering {
			allowed = append(allowed, b)
		}
	}

	if len(allowed) == 0 {
		return 0, nil
	}
	return f.Device.Write(allowed, offset)
}

// divertToAWG moves a packet the gateway's own stack produced onto the AmneziaWG
// device's queue when its destination is one of that device's peers, and reports whether it
// did. The first device has no peer for that address and would drop it.
func (f *filteredTUN) divertToAWG(raw []byte) bool {
	r := f.route.Load()
	if r == nil || r.main != f {
		return false
	}
	dst, ok := destinationOf(raw)
	if !ok || r.forDestination(dst) != r.awg {
		return false
	}
	return r.awg.enqueueOriginated(raw)
}

func (f *filteredTUN) allow(raw []byte, outbound bool) bool {
	if !outbound && daita.IsDummyPacket(raw) {
		f.dummyDropped.Add(1)
		return false
	}

	pkt, ok := ParsePacket(raw)
	if !ok {
		f.malformedDropped.Add(1)
		return false
	}

	taken, err := f.lanOwn(pkt, outbound)
	if !taken {
		if pkt, ok = f.serviceTable().meant(pkt); !ok {
			taken, err = true, errService
		}
	}
	switch {
	case taken:
	case outbound:
		err = f.filter.Outbound(pkt)
	default:
		err = f.filter.Inbound(pkt)
	}
	if err == nil {
		return true
	}

	if outbound {
		f.outboundDropped.Add(1)
	} else {
		f.inboundDropped.Add(1)
	}
	return false
}

const (
	ipv4MinHeaderLen = 20
	ipv6HeaderLen    = 40
)

// ParsePacket reads the addressing fields out of an IP packet.
//
// It reports false for anything it cannot make an access decision about, which the
// caller must treat as a drop: a packet whose header cannot be read is a packet
// whose destination cannot be checked.
func ParsePacket(b []byte) (Packet, bool) {
	if len(b) < 1 {
		return Packet{}, false
	}
	switch b[0] >> 4 {
	case 4:
		return parseIPv4(b)
	case 6:
		return parseIPv6(b)
	default:
		return Packet{}, false
	}
}

func parseIPv4(b []byte) (Packet, bool) {
	if len(b) < ipv4MinHeaderLen {
		return Packet{}, false
	}
	ihl := int(b[0]&0x0f) * 4
	if ihl < ipv4MinHeaderLen || len(b) < ihl {
		return Packet{}, false
	}

	totalLen := int(binary.BigEndian.Uint16(b[2:4]))
	if totalLen < ihl || totalLen > len(b) {
		// A declared length that does not fit the buffer means the packet was
		// truncated or forged. Either way the transport header cannot be trusted.
		return Packet{}, false
	}

	src, okSrc := netip.AddrFromSlice(b[12:16])
	dst, okDst := netip.AddrFromSlice(b[16:20])
	if !okSrc || !okDst {
		return Packet{}, false
	}

	fragOffset := binary.BigEndian.Uint16(b[6:8]) & 0x1fff
	pkt := Packet{
		Version:  4,
		Protocol: b[9],
		Src:      src,
		Dst:      dst,
		Fragment: fragOffset != 0,
		First:    fragOffset == 0 && b[6]&0x20 != 0,
	}
	if pkt.Fragment || pkt.First {
		pkt.Part = binary.BigEndian.Uint16(b[4:6])
	}
	if pkt.Protocol == ProtoTCP && (fragOffset == 1 || !pkt.Fragment && b[6]&0x20 != 0 && totalLen-ihl < 14) {
		// A fragment cut so that its flags are elsewhere (RFC 3128). No system makes one, only somebody who hides them.
		return Packet{}, false
	}
	if !pkt.Fragment {
		pkt.SrcPort, pkt.DstPort = transportPorts(pkt.Protocol, b[ihl:totalLen])
		pkt.TCPFlags = tcpFlags(pkt.Protocol, b[ihl:totalLen])
		if !pkt.First {
			pkt.Echo = echoOf(pkt.Protocol, b[ihl:totalLen])
		}
	}
	return pkt, true
}

func parseIPv6(b []byte) (Packet, bool) {
	if len(b) < ipv6HeaderLen {
		return Packet{}, false
	}
	payloadLen := int(binary.BigEndian.Uint16(b[4:6]))
	if ipv6HeaderLen+payloadLen > len(b) {
		return Packet{}, false
	}

	src, okSrc := netip.AddrFromSlice(b[8:24])
	dst, okDst := netip.AddrFromSlice(b[24:40])
	if !okSrc || !okDst {
		return Packet{}, false
	}

	pkt := Packet{Version: 6, Src: src, Dst: dst}
	next, payload, piece, ok := skipIPv6Extensions(b[6], b[ipv6HeaderLen:ipv6HeaderLen+payloadLen])
	if !ok {
		return Packet{}, false
	}
	pkt.Protocol, pkt.Fragment = next, piece == laterPiece
	if pkt.Fragment {
		return pkt, true
	}
	if piece == firstPiece && ((next == ProtoUDP && len(payload) < 4) || (next == ProtoTCP && len(payload) < 14)) {
		return Packet{}, false // the ports or the flags would follow in a later fragment, where nothing could check them
	}
	pkt.SrcPort, pkt.DstPort = transportPorts(next, payload)
	pkt.TCPFlags = tcpFlags(next, payload)
	return pkt, true
}

const (
	ipv6HopByHop    = 0
	ipv6Routing     = 43
	ipv6Fragment    = 44
	ipv6AuthHeader  = 51
	ipv6Destination = 60

	// maxIPv6Extensions is more than any sender has a reason for: each kind appears once, the destination options twice.
	maxIPv6Extensions = 4
)

// ipv6Piece is what part of a packet the sender's fragmentation left in this one.
type ipv6Piece int

const (
	whole ipv6Piece = iota
	firstPiece
	laterPiece
)

// skipIPv6Extensions goes through the headers between the IPv6 header and the transport header, and returns the
// transport protocol and its bytes. A later piece of a packet has no transport header.
// It refuses what it cannot see through: a chain that is cut short or too long, options after the first place hop-by-hop
// ones may stand in, a routing header (RFC 5095), and an authentication header.
func skipIPv6Extensions(next uint8, b []byte) (proto uint8, payload []byte, piece ipv6Piece, ok bool) {
	for n := 0; ; n++ {
		switch next {
		case ipv6HopByHop, ipv6Destination:
			if n == maxIPv6Extensions || (next == ipv6HopByHop && n > 0) || len(b) < 8 {
				return 0, nil, whole, false
			}
			size := (int(b[1]) + 1) * 8
			if size > len(b) {
				return 0, nil, whole, false
			}
			next, b = b[0], b[size:]
		case ipv6Fragment:
			if n == maxIPv6Extensions || len(b) < 8 {
				return 0, nil, whole, false
			}
			position := binary.BigEndian.Uint16(b[2:4])
			next, b = b[0], b[8:]
			if position>>3 != 0 {
				return next, b, laterPiece, true
			}
			if position&1 != 0 {
				piece = firstPiece
			}
		case ipv6Routing, ipv6AuthHeader:
			return 0, nil, whole, false
		default:
			return next, b, piece, true
		}
	}
}

// tcpFlags reads the flags that matter to a filter, 0 if they are not there. A packet with none of them opens no
// connection and ends none, like any in the middle of one.
func tcpFlags(proto uint8, payload []byte) acl.TCPFlags {
	if proto != ProtoTCP || len(payload) < 14 {
		return 0
	}
	if f := acl.TCPFlags(payload[13]) & (acl.TCPFin | acl.TCPSyn | acl.TCPRst | acl.TCPAck); f != 0 {
		return f
	}
	return acl.TCPAck
}

func transportPorts(proto uint8, payload []byte) (src, dst uint16) {
	switch proto {
	case ProtoTCP, ProtoUDP:
		if len(payload) < 4 {
			return 0, 0
		}
		return binary.BigEndian.Uint16(payload[0:2]), binary.BigEndian.Uint16(payload[2:4])
	default:
		return 0, 0
	}
}
