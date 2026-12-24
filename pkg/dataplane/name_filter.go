package dataplane

import (
	"context"
	"encoding/binary"
	"net"
	"net/netip"
	"strings"
	"sync/atomic"
	"time"

	"github.com/sovereign/proxy/v4/pkg/dns"
)

// The filter for names outside the mesh (ADR 0072). A gateway has one of two, or none:
//
//   - lists: a name on one is answered here, that it has no address, and nobody else hears of it. So is a name that
//     another one on a list hides behind (a CNAME), because trackers do that.
//   - the filter the home has already: its resolver is asked instead of the usual one, and what it says holds.
//
// Either comes after the mesh's own names, which it can not touch, and before the home addresses (homeNames), which work
// on what a filter let through. It holds for whoever resolves here: a device that chose an exit elsewhere resolves there,
// so the exit's choice counts. Nothing about a query is kept or written.

// NameFilter is what a MeshDNS filters with. The zero value lets everything through.
type NameFilter struct {
	Lists *dns.Blocklist
	Own   *OwnFilter
}

const (
	// blockedTTL is how long a device may remember that a name is blocked: short, so that an exception helps soon.
	blockedTTL = 300
	// ownFilterWait and ownFilterTries bound what a silent filter costs the first name it is asked for.
	ownFilterWait  = time.Second
	ownFilterTries = 2
	// ownFilterRest is how long a silent filter is not asked. The usual resolver answers meanwhile.
	ownFilterRest = 30 * time.Second
)

// browserDNS is the name Firefox asks for before it sends the names somewhere else on its own. "No such thing" means that
// this network has a filter, and Firefox stays with it.
const browserDNS = "use-application-dns.net"

// OwnFilter is the resolver of a filter that the home has already. It must be the same value for as long as the address is
// the same, or what is known about it is lost.
type OwnFilter struct {
	Addr netip.AddrPort

	restUntil atomic.Int64 // unix nanoseconds; 0 when it answered last
	asked     atomic.Bool
}

// Answers says whether the filter answered when it was last asked. known is false before the first question.
func (o *OwnFilter) Answers() (answers, known bool) {
	return o.restUntil.Load() == 0, o.asked.Load()
}

// Probe asks the filter for a name that it answers by itself, whether or not a device asked something. ctx bounds it.
func (o *OwnFilter) Probe(ctx context.Context) {
	query := []byte{0x4e, 0x52, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0}
	for label := range strings.SplitSeq(browserDNS, ".") {
		query = append(append(query, byte(len(label))), label...)
	}
	query = append(query, 0, 0, dnsTypeA, 0, 1)
	e := &egressStack{dial: (&net.Dialer{}).DialContext}
	for range ownFilterTries {
		if ctx.Err() != nil {
			return
		}
		if _, err := e.relay("udp", o.Addr, query, ownFilterWait); err == nil {
			o.Note(true, time.Now())
			return
		}
	}
	o.Note(false, time.Now())
}

func (o *OwnFilter) resting(now time.Time) bool { return now.UnixNano() < o.restUntil.Load() }

// Note keeps whether the filter answered a question.
func (o *OwnFilter) Note(answered bool, now time.Time) {
	if answered {
		o.restUntil.Store(0)
	} else {
		o.restUntil.Store(now.Add(ownFilterRest).UnixNano())
	}
	o.asked.Store(true)
}

// blocks says whether the lists answer for the question of a query.
func (f NameFilter) blocks(query []byte) bool {
	if f.Lists.Len() == 0 {
		return false
	}
	name := questionName(query)
	return name != "" && (name == browserDNS || f.Lists.Blocks(name))
}

// hides says whether an answer leads through a blocked name. An exception for the name that was asked covers that.
func (f NameFilter) hides(query, answer []byte) bool {
	if f.Lists.Len() == 0 || !anyRecord(answer, dnsTypeCNAME) || f.Lists.Allows(questionName(query)) {
		return false
	}
	hidden := false
	eachRecord(answer, dnsTypeCNAME, func(_ []byte, from, _ int) {
		if name, ok := readName(answer, from); ok {
			hidden = hidden || f.Lists.Blocks(name)
		}
	})
	return hidden
}

// askOwn asks the filter of the home. ok is false when it does not answer: the usual resolver does then, because a home
// whose filter is off must not lose the Internet with it.
func (e *egressStack) askOwn(o *OwnFilter, network string, query []byte) (answer []byte, ok bool) {
	if o.resting(time.Now()) {
		return nil, false
	}
	for range ownFilterTries {
		if answer, err := e.relay(network, o.Addr, query, ownFilterWait); err == nil {
			o.Note(true, time.Now())
			return answer, true
		}
	}
	// Not every filter answers over TCP, and that says nothing about the rest.
	if network == "udp" {
		o.Note(false, time.Now())
	}
	return nil, false
}

// blockedAnswer says that a name has no record of any kind, and for how long to believe it. It is not "no such name": that
// would hold for everything below as well (RFC 8020), where there can be an exception.
func blockedAnswer(query []byte) []byte {
	end, _ := dnsQuestion(query)
	if end == 0 {
		return servfail(query)
	}
	out := noRecords(query[:end])
	// One authority record, without which nobody remembers the answer (RFC 2308): SOA, IN, for the name asked for.
	out[9] = 1
	out = append(out, 0xc0, 12, 0, dnsTypeSOA, 0, 1)
	out = binary.BigEndian.AppendUint32(out, blockedTTL)
	// 22 bytes: the root for both names, then serial, refresh, retry, expire and minimum.
	out = append(out, 0, 22, 0, 0)
	for _, n := range [5]uint32{1, 3600, 600, 86400, blockedTTL} {
		out = binary.BigEndian.AppendUint32(out, n)
	}
	return out
}

// questionName is the name a query asks for, in small letters and without the dot at the end; "" for anything else.
func questionName(query []byte) string {
	if end, _ := dnsQuestion(query); end == 0 {
		return ""
	}
	name, _ := readName(query, 12)
	return name
}

// readName reads the name at i, wherever it goes on. It stops at a name longer than there can be, so also at one that
// leads back to itself.
func readName(b []byte, i int) (string, bool) {
	var name strings.Builder
	for jumps := 0; i >= 0 && i < len(b); {
		n := int(b[i])
		switch {
		case n == 0:
			return strings.ToLower(name.String()), true
		case n >= 0xc0:
			if jumps++; jumps > 32 || i+2 > len(b) {
				return "", false
			}
			i = int(binary.BigEndian.Uint16(b[i:]) & 0x3fff)
		case n >= 0x40 || i+1+n > len(b) || name.Len()+n > 254:
			return "", false
		default:
			if name.Len() > 0 {
				name.WriteByte('.')
			}
			name.Write(b[i+1 : i+1+n])
			i += 1 + n
		}
	}
	return "", false
}
