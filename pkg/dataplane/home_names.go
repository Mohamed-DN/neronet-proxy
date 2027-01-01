package dataplane

import (
	"encoding/binary"
	"errors"
	"net/netip"
	"strings"
	"time"

	"github.com/sovereign/proxy/v4/pkg/dns"
)

// Names that a home answers itself (ADR 0105), which others call split DNS.
//
// For a few endings the resolver of the home is asked, and for everything else nothing changes: no other name is heard
// there. Nobody else is asked for one of these, also when that resolver is silent, because a name of the home is nobody
// else's business and a stranger's answer for it would be believed.
//
// A device learns of it only what it may open. Anything else is answered as a name that is not there, in the same
// bytes, after as many questions to the home and after the same time, so that nobody can find out what stands in the home
// by asking.

// HomeNames are the endings that the resolver At answers, each in small letters and without a dot around it.
type HomeNames struct {
	Endings []string
	At      *OwnFilter
}

// owns says whether a query asks for a name that has one of the endings, or is one, in whatever class.
func (h *HomeNames) owns(query []byte) bool {
	if h == nil || h.At == nil {
		return false
	}
	name, _ := readName(query, 12)
	for _, e := range h.Endings {
		if before, is := strings.CutSuffix(name, e); is && (before == "" || strings.HasSuffix(before, ".")) {
			return true
		}
	}
	return false
}

// homeNamesNow are the names of the home that hold at this moment.
func (m *MeshDNS) homeNamesNow() *HomeNames {
	if m.Home == nil {
		return nil
	}
	return m.Home()
}

// homeNothingAfter is when a device hears that there is nothing under a name that it may not know of, or that is not there.
// A resolver answers its own names sooner than one that it has to ask others for. Slower than this, the next multiple counts.
var homeNothingAfter = 500 * time.Millisecond

var errNoHomeAnswer = errors.New("dataplane: the resolver of the home gave no answer")

// answerHome is the answer for a name of the home, as the device at src may have it, and when it may leave.
func (e *egressStack) answerHome(h *HomeNames, query []byte, network string, src netip.Addr) ([]byte, time.Time) {
	var atOnce time.Time
	end, kind := dnsQuestion(query)
	if end == 0 {
		return refusal(query), atOnce
	}
	asked := time.Now()
	nothing := noAddress(query[:end], homeNameTTL)
	unknown := func() ([]byte, time.Time) {
		return nothing, asked.Add((time.Since(asked)/homeNothingAfter + 1) * homeNothingAfter)
	}
	// Other kinds tell of other names: a list of services, a whole zone, or what comes next.
	if kind != dnsTypeA && kind != dnsTypeAAAA && kind != dnsTypeHTTPS {
		return nothing, atOnce
	}
	find, may := func(netip.Addr) (netip.Addr, bool) { return netip.Addr{}, false }, e.visibleTo(src)
	if e.away != nil {
		find = e.away(src)
	}
	// Whatever is asked for, the address of IPv4 decides whether the device may know of the name.
	four := query
	if kind != dnsTypeA {
		four = append([]byte(nil), query...)
		binary.BigEndian.PutUint16(four[end-4:], dnsTypeA)
	}
	answer, err := e.askHome(h, network, four)
	if err != nil {
		return servfail(query), atOnce
	}
	there, inside := onlyWhatMay(answer, find, may)
	if kind != dnsTypeA {
		if there && (kind == dnsTypeHTTPS || inside) {
			return nothing, atOnce // it could name another address of the thing, which would lead past the mesh
		}
		if kind == dnsTypeHTTPS {
			return unknown()
		}
		// Asked also for a name that the device may not know of: one question less would tell.
		if answer, err = e.askHome(h, network, query); err != nil {
			return servfail(query), atOnce
		}
		there, _ = onlyWhatMay(answer, find, may)
		there = there && !inside
	}
	if !there {
		return unknown()
	}
	if answer = answersAlone(answer); answer == nil {
		return servfail(query), atOnce
	}
	return answer, atOnce
}

// askHome asks the resolver of the home, and takes only an answer to this very question.
func (e *egressStack) askHome(h *HomeNames, network string, query []byte) ([]byte, error) {
	end, _ := dnsQuestion(query)
	for range ownFilterTries {
		answer, err := e.relay(network, h.At.Addr, query, ownFilterWait)
		if err == nil && len(answer) >= 12 && answer[2]&0x02 != 0 && network == "udp" { // cut off
			if whole, err := e.relay("tcp", h.At.Addr, query, ownFilterWait); err == nil {
				answer = whole
			}
		}
		if at, _ := dnsQuestion(answer); err != nil || at != end || answer[2]&0x80 == 0 || answer[0] != query[0] || answer[1] != query[1] ||
			!strings.EqualFold(string(answer[12:at]), string(query[12:end])) {
			continue
		}
		if code := answer[3] & 0x0f; code == 0 || code == 3 { // an answer, or no such name
			return answer, nil
		}
		return nil, errNoHomeAnswer
	}
	// Not every resolver answers over TCP, and that says nothing about the rest.
	if network == "udp" {
		h.At.probeAside()
	}
	return nil, errNoHomeAnswer
}

// onlyWhatMay leaves in an answer the addresses of the Internet and those that the device may open, where find knows one of
// the mesh for it in that one's place. there says whether an address is left, and inside whether there was one that is not
// of the Internet.
//
// An address that the device may not know of is written over with one that it may: a record cannot be cut out of a
// message whose names point at each other.
func onlyWhatMay(answer []byte, find func(netip.Addr) (netip.Addr, bool), may dns.Visible) (there, inside bool) {
	var shown []byte
	var hidden [][]byte
	for _, kind := range [2]uint16{dnsTypeA, dnsTypeAAAA} {
		eachRecord(answer, kind, func(ttl []byte, from, to int) {
			data := answer[from:to]
			a, ok := netip.AddrFromSlice(data)
			if !ok {
				hidden = append(hidden, data)
				return
			}
			binary.BigEndian.PutUint32(ttl, min(binary.BigEndian.Uint32(ttl), homeNameTTL))
			outside := ofTheInternet(a)
			inside = inside || !outside
			if away, is := find(a); is && a.Is4() {
				four := away.As4()
				copy(data, four[:])
				shown = data
			} else if outside || may(a.Unmap(), nil) {
				shown = data
			} else {
				hidden = append(hidden, data)
			}
		})
	}
	for _, data := range hidden {
		if len(shown) != len(data) {
			return false, true
		}
		copy(data, shown)
	}
	return shown != nil, inside
}

// shared is the range of providers and of the mesh (RFC 6598).
var shared = netip.MustParsePrefix("100.64.0.0/10")

func ofTheInternet(a netip.Addr) bool {
	a = a.Unmap()
	return a.IsGlobalUnicast() && !a.IsPrivate() && !shared.Contains(a)
}

// answersAlone cuts off what an answer says besides: the servers of the zone and the addresses of other names. It is nil for
// one that cannot be read to its end.
func answersAlone(answer []byte) []byte {
	i, _ := dnsQuestion(answer)
	for n := binary.BigEndian.Uint16(answer[6:]); n > 0; n-- {
		if i = skipName(answer, i); i < 0 || i+10 > len(answer) {
			return nil
		}
		if i += 10 + int(binary.BigEndian.Uint16(answer[i+8:])); i > len(answer) {
			return nil
		}
	}
	clear(answer[8:12])
	answer[2] &^= 0x04 // not the word of the zone's own server
	answer[3] &^= 0x20 // nor what the resolver checked
	return answer[:i]
}
