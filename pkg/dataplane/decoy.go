package dataplane

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"net/netip"
	"sync"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
)

// Decoys (ADR 0055): TCP ports of this node that nobody has a reason to use. Whoever tries one is reported.
//
// Nothing listens on them. A connection attempt is answered here, on the decrypted packet, without a socket and
// without remembering it: the sequence number of the answer is a keyed hash of the connection (a SYN cookie), so the
// first data that comes back proves that somebody completed the handshake and began to speak. It is then reset. What
// was said is neither read nor kept.
//
// The two are told apart because they mean different things. A connection that is opened and left alone is what a
// program that lists the devices of a network does; one that speaks wanted what it believed to be there.
//
// The source address cannot be forged: WireGuard lets a peer use its own addresses only, before a packet comes here. A
// peer that carries whole networks, an exit or a subnet router, has all of theirs, so a packet from an address that no
// peer was given by itself is not for a decoy: the filter judges it like any other.

const (
	// MaxDecoys bounds the decoys of one node.
	MaxDecoys = 16
	// maxDecoyTouches bounds what is kept while the control plane cannot be told.
	maxDecoyTouches = 1024
	// decoyCookieLife is how long an answer stays good: between one and two of these.
	decoyCookieLife = time.Minute
)

// DecoyTouch is what one device did to one decoy since the last Take.
type DecoyTouch struct {
	Peer netip.Addr
	Port uint16
	// Opened counts connection attempts, Spoke those that then sent data.
	Opened, Spoke uint32
	First, Last   time.Time
}

type decoyKey struct {
	peer netip.Addr
	port uint16
}

// Decoys is the set of decoy ports of a node and what happened to them.
type Decoys struct {
	secret [32]byte
	now    func() time.Time

	mu      sync.RWMutex
	ports   map[uint16]bool
	touches map[decoyKey]*DecoyTouch
	changed chan struct{}
}

// NewDecoys returns an empty set.
func NewDecoys() (*Decoys, error) {
	d := &Decoys{now: time.Now, touches: map[decoyKey]*DecoyTouch{}, changed: make(chan struct{}, 1)}
	if _, err := rand.Read(d.secret[:]); err != nil {
		return nil, err
	}
	return d, nil
}

// SetPorts makes the decoy ports the ones given.
func (d *Decoys) SetPorts(ports []uint16) error {
	set := make(map[uint16]bool, len(ports))
	for _, p := range ports {
		if p != 0 {
			set[p] = true
		}
	}
	if len(set) > MaxDecoys {
		return errors.New("dataplane: too many decoys")
	}
	d.mu.Lock()
	d.ports = set
	d.mu.Unlock()
	return nil
}

// Changed receives a value after a touch that Take has not returned yet.
func (d *Decoys) Changed() <-chan struct{} { return d.changed }

// Take returns the touches since the last call and forgets them.
func (d *Decoys) Take() []DecoyTouch {
	d.mu.Lock()
	defer d.mu.Unlock()
	out := make([]DecoyTouch, 0, len(d.touches))
	for _, t := range d.touches {
		out = append(out, *t)
	}
	clear(d.touches)
	return out
}

// PutBack returns touches that could not be reported, to be taken again.
func (d *Decoys) PutBack(touches []DecoyTouch) {
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, t := range touches {
		d.add(t)
	}
}

// add merges a touch into what is kept. The caller holds the lock.
func (d *Decoys) add(t DecoyTouch) {
	key := decoyKey{t.Peer, t.Port}
	have := d.touches[key]
	if have == nil {
		if len(d.touches) < maxDecoyTouches {
			d.touches[key] = &t
		}
		return
	}
	have.Opened += t.Opened
	have.Spoke += t.Spoke
	if t.First.Before(have.First) {
		have.First = t.First
	}
	if t.Last.After(have.Last) {
		have.Last = t.Last
	}
}

func (d *Decoys) note(pkt Packet, opened, spoke uint32) {
	now := d.now()
	d.mu.Lock()
	d.add(DecoyTouch{Peer: pkt.Src.Unmap(), Port: pkt.DstPort, Opened: opened, Spoke: spoke, First: now, Last: now})
	d.mu.Unlock()
	select {
	case d.changed <- struct{}{}:
	default:
	}
}

func (d *Decoys) has(port uint16) bool {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.ports[port]
}

// handle takes a packet to a decoy port and returns the packet to send back, or nil.
func (d *Decoys) handle(raw []byte, pkt Packet) []byte {
	seg, ok := tcpSegment(raw, pkt.Version)
	if !ok {
		return nil
	}
	seq, ack := binary.BigEndian.Uint32(seg[4:8]), binary.BigEndian.Uint32(seg[8:12])
	headerLen := int(seg[12]>>4) * 4
	if headerLen < 20 || headerLen > len(seg) {
		return nil
	}
	said := uint32(len(seg) - headerLen)
	switch pkt.TCPFlags & (acl.TCPSyn | acl.TCPAck | acl.TCPRst) {
	case acl.TCPSyn:
		d.note(pkt, 1, 0)
		return tcpReply(pkt, d.cookie(pkt, seq, d.now()), seq+1, acl.TCPSyn|acl.TCPAck)
	case acl.TCPAck:
		now := d.now()
		// The first data of a connection has the sequence number after that of its SYN, so a connection counts once.
		if said == 0 || (ack-1 != d.cookie(pkt, seq-1, now) && ack-1 != d.cookie(pkt, seq-1, now.Add(-decoyCookieLife))) {
			return nil
		}
		d.note(pkt, 0, 1)
		return tcpReply(pkt, ack, seq+said, acl.TCPRst|acl.TCPAck)
	}
	return nil
}

// cookie is the sequence number this node opens a connection with: only who received it can name it.
func (d *Decoys) cookie(pkt Packet, clientSeq uint32, at time.Time) uint32 {
	mac := hmac.New(sha256.New, d.secret[:])
	src, dst := pkt.Src.As16(), pkt.Dst.As16()
	mac.Write(src[:])
	mac.Write(dst[:])
	var b [16]byte
	binary.BigEndian.PutUint16(b[0:], pkt.SrcPort)
	binary.BigEndian.PutUint16(b[2:], pkt.DstPort)
	binary.BigEndian.PutUint32(b[4:], clientSeq)
	binary.BigEndian.PutUint64(b[8:], uint64(at.Unix()/int64(decoyCookieLife/time.Second)))
	mac.Write(b[:])
	return binary.BigEndian.Uint32(mac.Sum(nil))
}

// tcpSegment returns the TCP header and data of a packet that ParsePacket accepted.
func tcpSegment(raw []byte, version uint8) ([]byte, bool) {
	var seg []byte
	if version == 4 {
		seg = raw[int(raw[0]&0x0f)*4 : binary.BigEndian.Uint16(raw[2:4])]
	} else {
		end := ipv6HeaderLen + int(binary.BigEndian.Uint16(raw[4:6]))
		_, payload, piece, ok := skipIPv6Extensions(raw[6], raw[ipv6HeaderLen:end])
		if !ok || piece == laterPiece {
			return nil, false
		}
		seg = payload
	}
	return seg, len(seg) >= 20
}

// tcpReply builds a TCP packet without data, back to where pkt came from.
func tcpReply(pkt Packet, seq, ack uint32, flags acl.TCPFlags) []byte {
	const tcpLen = 20
	ipLen := ipv4MinHeaderLen
	if pkt.Version == 6 {
		ipLen = ipv6HeaderLen
	}
	b := make([]byte, ipLen+tcpLen)
	src, dst := pkt.Dst.AsSlice(), pkt.Src.AsSlice()
	if pkt.Version == 6 {
		b[0] = 6 << 4
		binary.BigEndian.PutUint16(b[4:], tcpLen)
		b[6], b[7] = ProtoTCP, 64
		copy(b[8:], src)
		copy(b[24:], dst)
	} else {
		b[0] = 4<<4 | ipv4MinHeaderLen/4
		binary.BigEndian.PutUint16(b[2:], uint16(len(b)))
		binary.BigEndian.PutUint16(b[6:], 0x4000) // do not fragment
		b[8], b[9] = 64, ProtoTCP
		copy(b[12:], src)
		copy(b[16:], dst)
		binary.BigEndian.PutUint16(b[10:], ^onesSum(0, b[:ipv4MinHeaderLen]))
	}
	t := b[ipLen:]
	binary.BigEndian.PutUint16(t[0:], pkt.DstPort)
	binary.BigEndian.PutUint16(t[2:], pkt.SrcPort)
	binary.BigEndian.PutUint32(t[4:], seq)
	binary.BigEndian.PutUint32(t[8:], ack)
	t[12] = tcpLen / 4 << 4
	t[13] = uint8(flags)
	binary.BigEndian.PutUint16(t[14:], 65535)
	sum := onesSum(uint32(onesSum(uint32(ProtoTCP)+tcpLen, src)), dst)
	binary.BigEndian.PutUint16(t[16:], ^onesSum(uint32(sum), t))
	return b
}

// onesSum is the sum the IP and TCP checksums are the complement of. b has an even length.
func onesSum(sum uint32, b []byte) uint16 {
	for i := 0; i+1 < len(b); i += 2 {
		sum += uint32(binary.BigEndian.Uint16(b[i:]))
	}
	for sum > 0xffff {
		sum = sum>>16 + sum&0xffff
	}
	return uint16(sum)
}

// SetDecoys installs the decoys of this device, or removes them with nil.
func (d *Device) SetDecoys(decoys *Decoys) {
	if d.filter.decoys.Swap(decoys) == nil && decoys != nil {
		// Answers are sent from the queue the relay uses, which a read that began before does not look at.
		d.filter.wakeIfDirect()
	}
}

// decoyWrite takes a decrypted packet addressed to a decoy of this node and reports whether it took it.
func (f *filteredTUN) decoyWrite(raw []byte, d *Decoys) bool {
	pkt, ok := ParsePacket(raw)
	if !ok || pkt.Protocol != ProtoTCP || pkt.Fragment || !d.has(pkt.DstPort) || !f.isLocal(pkt.Dst) {
		return false
	}
	if peers := f.peers.Load(); peers == nil || !(*peers)[pkt.Src.Unmap()] {
		return false
	}
	if reply := d.handle(raw, pkt); reply != nil {
		f.enqueueOriginated(reply)
	}
	f.inboundDropped.Add(1)
	return true
}
