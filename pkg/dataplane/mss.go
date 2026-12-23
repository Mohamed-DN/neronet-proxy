package dataplane

import (
	"encoding/binary"

	"github.com/sovereign/proxy/v4/pkg/acl"
)

// A profile device runs somebody else's WireGuard app, on lines this project does not choose, and what the app does with
// a packet too large for its line is out of reach: some send it in pieces, some fail to send it, and some lines drop the
// pieces. What the gateway can do is have both ends of a TCP connection send smaller packets, by lowering the segment
// size they announce to each other when they connect, as home routers do for PPPoE lines. It needs no setting in the
// profile, and reaches the profiles already handed out.

// profilePacket is the largest packet a TCP connection of a profile device carries. With WireGuard's 80 bytes over IPv6
// it is 1280, which every line that carries IPv6 takes whole.
const profilePacket = 1200

// clampSegments lowers the segment size announced by a packet that opens a TCP connection to or from a profile device.
func (f *filteredTUN) clampSegments(raw []byte) {
	segment, limit, ok := openingSegment(raw)
	if !ok {
		return
	}
	pkt, ok := ParsePacket(raw)
	if !ok {
		return
	}
	forward, egress := f.forward.Load(), f.egress.Load()
	if (forward != nil && forward.involves(pkt)) || (egress != nil && egress.involves(pkt)) {
		lowerMSS(segment, limit)
	}
}

// openingSegment returns the TCP part of a packet that opens a connection, and the segment size that fits profilePacket.
func openingSegment(b []byte) (segment []byte, limit uint16, ok bool) {
	if len(b) < ipv4MinHeaderLen {
		return nil, 0, false
	}
	switch b[0] >> 4 {
	case 4:
		if b[9] != ProtoTCP || binary.BigEndian.Uint16(b[6:8])&0x1fff != 0 {
			return nil, 0, false
		}
		header := int(b[0]&0x0f) * 4
		if header < ipv4MinHeaderLen || len(b) < header {
			return nil, 0, false
		}
		segment, limit = b[header:], profilePacket-ipv4MinHeaderLen-tcpHeaderLen
	case 6:
		// A connection behind extension headers is rare enough to be left as it is.
		if len(b) < ipv6HeaderLen || b[6] != ProtoTCP {
			return nil, 0, false
		}
		segment, limit = b[ipv6HeaderLen:], profilePacket-ipv6HeaderLen-tcpHeaderLen
	default:
		return nil, 0, false
	}
	return segment, limit, len(segment) >= tcpHeaderLen && acl.TCPFlags(segment[13])&acl.TCPSyn != 0
}

const tcpHeaderLen = 20

// lowerMSS rewrites the maximum segment size option of a TCP segment when it is above limit, and its checksum with it.
func lowerMSS(segment []byte, limit uint16) {
	end := int(segment[12]>>4) * 4
	if end > len(segment) {
		return
	}
	for i := tcpHeaderLen; i < end; {
		switch segment[i] {
		case 0: // end of the options
			return
		case 1: // padding
			i++
			continue
		}
		if i+1 >= end || segment[i+1] < 2 || i+int(segment[i+1]) > end {
			return
		}
		if segment[i] == 2 && segment[i+1] == 4 {
			if old := binary.BigEndian.Uint16(segment[i+2:]); old > limit {
				binary.BigEndian.PutUint16(segment[i+2:], limit)
				// The checksum adds up 16-bit words from the start of the segment. An option at an odd place puts its bytes
				// in the other half of their words, which swaps them in the sum.
				from, to := old, limit
				if i%2 != 0 {
					from, to = from<<8|from>>8, to<<8|to>>8
				}
				replaceInChecksum(segment[16:18], from, to)
			}
			return
		}
		i += int(segment[i+1])
	}
}

// replaceInChecksum updates an internet checksum for one 16-bit word that changed (RFC 1624, eqn. 3).
func replaceInChecksum(sum []byte, from, to uint16) {
	s := uint32(^binary.BigEndian.Uint16(sum)) + uint32(^from) + uint32(to)
	for s>>16 != 0 {
		s = s&0xffff + s>>16
	}
	binary.BigEndian.PutUint16(sum, ^uint16(s))
}
