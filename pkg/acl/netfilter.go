package acl

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"

	"github.com/sovereign/proxy/v4/pkg/flowtable"
)

var (
	ErrNoPolicyLoaded      = errors.New("no active ACL policy loaded: default deny")
	ErrOutboundBlockedDrop = errors.New("connection blocked by outbound policy DROP rule")
	ErrOutboundDefaultDeny = errors.New("no matching outbound ACL rule: default deny")
	ErrInboundBlockedDrop  = errors.New("inbound packet dropped by policy DROP rule")
	ErrInboundDefaultDeny  = errors.New("inbound packet dropped: no matching rule (default deny)")
)

// flow names one direction of a conversation: a packet from src to dst.
type flow struct {
	src, dst         netip.Addr
	srcPort, dstPort uint16
	proto            Protocol
}

func flowOf(src net.IP, srcPort uint16, dst net.IP, dstPort uint16, proto Protocol) flow {
	return flow{src: addrOf(src), dst: addrOf(dst), srcPort: srcPort, dstPort: dstPort, proto: proto}
}

func addrOf(ip net.IP) netip.Addr {
	a, _ := netip.AddrFromSlice(ip)
	return a.Unmap()
}

// TCPFlags are the flags of a TCP packet that say where in its connection it stands. Zero is for a caller that does
// not know them.
type TCPFlags uint8

const (
	TCPFin TCPFlags = 0x01
	TCPSyn TCPFlags = 0x02
	TCPRst TCPFlags = 0x04
	TCPAck TCPFlags = 0x10
)

// opens is the first packet of a connection: only it says which end opened it. Some systems also take one with a FIN
// for that.
func (f TCPFlags) opens() bool { return f&(TCPSyn|TCPAck) == TCPSyn }

// ends is a packet after which the connection is over, or one half of it.
func (f TCPFlags) ends() bool { return f&(TCPFin|TCPRst) != 0 }

const (
	defaultFlowTTL = 120 * time.Second
	// tcpFlowTTL is how long a silent TCP connection is remembered. Systems check a silent one after two hours, and
	// a server may have something to say to a quiet client at any time.
	tcpFlowTTL = 3 * time.Hour
)

// Marks of a flow in the brief table.
const (
	// markEnded: a FIN or RST was seen. The connection is not taken for an open one again.
	markEnded = 1
)

// flows are remembered conversations. Each table has one lifetime (flowtable), so open TCP connections have their own:
// lasting holds those, brief everything else, also a TCP connection that is only being opened or that has ended.
type flows struct {
	brief, lasting *flowtable.Table[flow]
}

func newFlows(room int) flows {
	half := max(room/2, 1)
	return flows{brief: flowtable.New[flow](half), lasting: flowtable.New[flow](half)}
}

func (t flows) live(f flow, now time.Time) bool {
	return f.proto == ProtocolTCP && t.lasting.Live(f, now) || t.brief.Live(f, now)
}

func (t flows) forget(f flow) {
	t.brief.Delete(f)
	t.lasting.Delete(f)
}

// isConnection is false for a later fragment too: it has no ports and tells nothing about its connection.
func (f flow) isConnection() bool {
	return f.proto == ProtocolTCP && (f.srcPort != 0 || f.dstPort != 0)
}

// NetstackFilter enforces compiled ACL rules inside client bridge netstack
type NetstackFilter struct {
	mu     sync.RWMutex
	policy *CompiledPeerPolicy
	// The rules of the policy by peer, in their order.
	outbound, inbound map[netip.Addr][]CompiledFilterRule
	// ruleAddress is SetIPv6.
	ruleAddress map[netip.Addr]netip.Addr
	// conntrack holds the packets expected in return for the ones an outbound rule let out, by the peer they
	// come from.
	conntrack flows
	// How long a flow lives after its last packet, and an open TCP connection.
	conntrackTTL, tcpTTL time.Duration
	// strangers is until when a TCP packet in the middle of a connection the filter has never seen, and that the peer
	// may not open, is taken for one this node opened before the filter started. Later it would be remembered.
	strangers time.Time
	// answers holds the flows an inbound rule let in, for a mesh node's own filter or,
	// at a gateway, a profile device's (ADR 0029): the node may answer them although no
	// outbound rule names the other end. Each is the flow as it arrived, by the peer that opened it.
	answers flows
	// exitRoute: this node sends its internet traffic through the mesh exit it chose (ADR 0032 addendum). The
	// packet filter then lets TCP and UDP to public addresses out, and their replies in; the exit applies the
	// rules the organisation wrote, so the check is not made twice with a policy that has no internet in it.
	exitRoute atomic.Bool
}

// SetExitRoute says whether this node sends its internet traffic through a mesh exit it chose.
func (nf *NetstackFilter) SetExitRoute(on bool) { nf.exitRoute.Store(on) }

// ExitRoute reports SetExitRoute.
func (nf *NetstackFilter) ExitRoute() bool { return nf.exitRoute.Load() }

// NewNetstackFilter creates an initialized client netstack filter
func NewNetstackFilter() *NetstackFilter { return NewNetstackFilterFor(flowtable.DefaultMax) }

// NewNetstackFilterFor is NewNetstackFilter with room for that many live flows in each direction. A gateway holds
// one filter for every profile device, so it gives each less.
func NewNetstackFilterFor(room int) *NetstackFilter {
	return &NetstackFilter{
		conntrack:    newFlows(room),
		conntrackTTL: defaultFlowTTL,
		tcpTTL:       tcpFlowTTL,
		strangers:    time.Now().Add(tcpFlowTTL),
		answers:      newFlows(room),
	}
}

// SetConntrackTTL configures the stateful connection tracking timeout, for TCP connections as well.
func (nf *NetstackFilter) SetConntrackTTL(ttl time.Duration) {
	nf.mu.Lock()
	defer nf.mu.Unlock()
	nf.conntrackTTL, nf.tcpTTL = ttl, ttl
}

// UpdatePolicy installs a new compiled policy received from control plane. It applies to the flows already open as
// well: what the filter remembers says only who opened a flow, and every packet is still held to the rules.
func (nf *NetstackFilter) UpdatePolicy(p *CompiledPeerPolicy) {
	var outbound, inbound map[netip.Addr][]CompiledFilterRule
	if p != nil {
		outbound, inbound = rulesByPeer(p.OutboundRules), rulesByPeer(p.InboundRules)
	}
	nf.mu.Lock()
	defer nf.mu.Unlock()
	nf.policy, nf.outbound, nf.inbound = p, outbound, inbound
}

// SetIPv6 says which device each overlay IPv6 address belongs to, by the IPv4 address the rules name that device with.
// It holds this node's own address too. A rule is about a device, so it then covers both its addresses. An IPv6 address
// that is not here has no rules, and default deny drops it.
//
// The flows of an address that left its device are forgotten: they were the old device's, not the next one's.
func (nf *NetstackFilter) SetIPv6(ipv4Of map[netip.Addr]netip.Addr) {
	nf.mu.Lock()
	defer nf.mu.Unlock()
	left := map[netip.Addr]bool{}
	for v6, v4 := range nf.ruleAddress {
		if now, ok := ipv4Of[v6]; !ok || now != v4 {
			left[v6] = true
		}
	}
	nf.ruleAddress = ipv4Of
	if len(left) == 0 {
		return
	}
	stays := func(f flow, _ time.Time) bool { return !left[f.src] && !left[f.dst] }
	for _, t := range []flows{nf.conntrack, nf.answers} {
		t.brief.Keep(stays)
		t.lasting.Keep(stays)
	}
}

// RetireIPv6 takes away the addresses that SetIPv6 is about to give to another device or to none. Until then they have
// no rules, so neither the old device nor the new one is judged by the other's while the peers change.
func (nf *NetstackFilter) RetireIPv6(next map[netip.Addr]netip.Addr) {
	nf.mu.RLock()
	stay := make(map[netip.Addr]netip.Addr, len(nf.ruleAddress))
	for v6, v4 := range nf.ruleAddress {
		if next[v6] == v4 {
			stay[v6] = v4
		}
	}
	nf.mu.RUnlock()
	nf.SetIPv6(stay)
}

// named is the address the rules know the device at a by.
func (nf *NetstackFilter) named(a netip.Addr) netip.Addr {
	if v4, ok := nf.ruleAddress[a]; ok {
		return v4
	}
	return a
}

// match is the action of the first rule in the table that covers a device, protocol and port; "" when none does.
func (nf *NetstackFilter) match(table map[netip.Addr][]CompiledFilterRule, peer netip.Addr, proto Protocol, port uint16) Action {
	peer = nf.named(peer)
	return firstMatch(table[peer], peer.AsSlice(), proto, port)
}

func rulesByPeer(rules []CompiledFilterRule) map[netip.Addr][]CompiledFilterRule {
	byPeer := make(map[netip.Addr][]CompiledFilterRule)
	for _, r := range rules {
		peer := addrOf(r.AllowedPeerVIP)
		byPeer[peer] = append(byPeer[peer], r)
	}
	return byPeer
}

// GetPolicy returns the currently active compiled policy
func (nf *NetstackFilter) GetPolicy() *CompiledPeerPolicy {
	nf.mu.RLock()
	defer nf.mu.RUnlock()
	return nf.policy
}

// ConntrackCount returns the number of active conntrack entries
func (nf *NetstackFilter) ConntrackCount() int {
	nf.mu.Lock()
	defer nf.mu.Unlock()
	nf.purgeExpiredLocked()
	return nf.conntrack.brief.Len() + nf.conntrack.lasting.Len()
}

// EvaluateOutbound tests whether a client may initiate an outbound connection
func (nf *NetstackFilter) EvaluateOutbound(destVIP net.IP, proto Protocol, port uint16) error {
	return nf.EvaluateOutbound4Tuple(nil, 0, destVIP, port, proto)
}

// EvaluateOutbound4Tuple tests outbound connection and records 4-tuple conntrack state
func (nf *NetstackFilter) EvaluateOutbound4Tuple(srcVIP net.IP, srcPort uint16, destVIP net.IP, destPort uint16, proto Protocol) error {
	return nf.EvaluateOutboundPacket(srcVIP, srcPort, destVIP, destPort, proto, 0)
}

// EvaluateOutboundPacket is EvaluateOutbound4Tuple for a packet whose TCP flags are known.
func (nf *NetstackFilter) EvaluateOutboundPacket(srcVIP net.IP, srcPort uint16, destVIP net.IP, destPort uint16, proto Protocol, flags TCPFlags) error {
	nf.mu.RLock()
	policy, action := nf.policy, nf.match(nf.outbound, addrOf(destVIP), proto, destPort)
	nf.mu.RUnlock()

	if policy == nil {
		return ErrNoPolicyLoaded
	}

	switch action {
	case "":
		return fmt.Errorf("%w: %s:%d/%s", ErrOutboundDefaultDeny, destVIP.String(), destPort, proto)
	case ActionAccept:
		if srcVIP == nil {
			srcVIP = policy.OverlayIPv4
		}
		nf.recordSent(srcVIP, srcPort, destVIP, destPort, proto, flags)
		return nil
	default:
		return fmt.Errorf("%w: %s:%d/%s", ErrOutboundBlockedDrop, destVIP.String(), destPort, proto)
	}
}

// EvaluateInbound tests whether an inbound packet/stream from a peer is permitted
func (nf *NetstackFilter) EvaluateInbound(srcVIP net.IP, srcPort uint16, destPort uint16, proto Protocol) error {
	_, err := nf.evaluateInbound(srcVIP, srcPort, nil, destPort, proto, 0)
	return err
}

// EvaluateInboundAnswerable is EvaluateInbound for a filter whose outbound check
// consults IsAnswer: a mesh node's own (dataplane.ACLFilter) and, at a gateway, a
// profile device's (ADR 0029). When a rule accepts the packet, its exact reverse
// becomes an answer the node may send (IsAnswer) for as long as the flow keeps
// arriving.
//
// A packet let in by conntrack records nothing. It is the answer to the node's own
// flow, and the node's further packets in that flow stay under its outbound rules: a
// rule deleted or a DROP written later still cuts them.
func (nf *NetstackFilter) EvaluateInboundAnswerable(srcVIP net.IP, srcPort uint16, dstVIP net.IP, destPort uint16, proto Protocol) error {
	return nf.EvaluateInboundPacket(srcVIP, srcPort, dstVIP, destPort, proto, 0)
}

// EvaluateInboundPacket is EvaluateInboundAnswerable for a packet whose TCP flags are known.
//
// The first packet of a connection is judged by the inbound rules alone, and the connection is then the peer's, even on
// ports this node used before. In a connection this node opened, a later packet that a rule lets in makes no answer
// either: a rule written against the node's own connections must still cut them.
func (nf *NetstackFilter) EvaluateInboundPacket(srcVIP net.IP, srcPort uint16, dstVIP net.IP, destPort uint16, proto Protocol, flags TCPFlags) error {
	byConntrack, err := nf.evaluateInbound(srcVIP, srcPort, dstVIP, destPort, proto, flags)
	if err != nil || byConntrack && !flags.ends() {
		return err
	}
	arrived := flowOf(srcVIP, srcPort, dstVIP, destPort, proto)
	now := time.Now()
	nf.mu.Lock()
	defer nf.mu.Unlock()
	known := arrived.isConnection() && flags != 0
	switch {
	case known && flags.opens():
		nf.conntrack.forget(arrived)
	case known && nf.conntrack.live(arrived, now):
		// Only while the node may still send: else the peer could shorten the memory that keeps this from being its own.
		// And only once: the peer must not keep the way back open alone.
		if byConntrack && nf.conntrack.brief.Mark(arrived, now) != markEnded {
			nf.putLocked(nf.conntrack, arrived, now, flags)
		}
		return nil
	case byConntrack:
		return nil
	}
	nf.putAnswerLocked(arrived, now, flags)
	return nil
}

// putLocked remembers a flow, or that it is still used.
func (nf *NetstackFilter) putLocked(t flows, f flow, now time.Time, flags TCPFlags) {
	mark := uint8(0)
	if f.isConnection() && flags != 0 && (flags&TCPSyn == 0 || flags.ends() && !flags.opens()) {
		if !flags.ends() && t.brief.Mark(f, now) != markEnded {
			t.brief.Delete(f)
			t.lasting.Put(f, f.src, now, now.Add(nf.tcpTTL), 0)
			return
		}
		mark = markEnded
	}
	t.lasting.Delete(f)
	t.brief.Put(f, f.src, now, now.Add(nf.conntrackTTL), mark)
}

// putAnswerLocked remembers a flow the peer opened. While a connection nobody saw being opened may be taken for this
// node's, the peer's are not forgotten: each is kept as long as an open one, and when one had to make room that time is
// over.
func (nf *NetstackFilter) putAnswerLocked(arrived flow, now time.Time, flags TCPFlags) {
	if !arrived.isConnection() || !now.Before(nf.strangers) {
		nf.putLocked(nf.answers, arrived, now, flags)
		return
	}
	nf.answers.brief.Delete(arrived)
	if nf.answers.lasting.Put(arrived, arrived.src, now, now.Add(nf.tcpTTL), 0) {
		nf.strangers = now
	}
}

// IsAnswer reports whether a packet this node sends, srcVIP:srcPort -> dstVIP:dstPort,
// is the reverse of a flow EvaluateInboundAnswerable accepted by rule, that has not
// expired and that the rules still accept.
func (nf *NetstackFilter) IsAnswer(srcVIP net.IP, srcPort uint16, dstVIP net.IP, dstPort uint16, proto Protocol) bool {
	arrived := flowOf(dstVIP, dstPort, srcVIP, srcPort, proto)
	nf.mu.RLock()
	defer nf.mu.RUnlock()
	return nf.answers.live(arrived, time.Now()) &&
		nf.match(nf.inbound, arrived.src, proto, srcPort) == ActionAccept
}

// IsAnswerPacket is IsAnswer for a packet whose TCP flags are known: the first one of a connection is no answer, and
// after the last one the flow is soon forgotten.
//
// A filter that has just started has seen no connection being opened. A peer that waits for this node's data sends
// nothing that would show the connection, so until strangers a packet in the middle of one is taken for an answer when
// the rules let the peer open it. It may be one that this node opened: then only the receiver's rules end it.
func (nf *NetstackFilter) IsAnswerPacket(srcVIP net.IP, srcPort uint16, dstVIP net.IP, dstPort uint16, proto Protocol, flags TCPFlags) bool {
	if flags.opens() {
		return false
	}
	known := nf.IsAnswer(srcVIP, srcPort, dstVIP, dstPort, proto)
	if known && !flags.ends() {
		return true
	}
	if !known && (flags == 0 || flags&TCPSyn != 0 || proto != ProtocolTCP) {
		return false
	}
	arrived := flowOf(dstVIP, dstPort, srcVIP, srcPort, proto)
	now := time.Now()
	nf.mu.Lock()
	defer nf.mu.Unlock()
	if known {
		if nf.answers.live(arrived, now) {
			nf.putAnswerLocked(arrived, now, flags)
		}
		return true
	}
	if !arrived.isConnection() || !now.Before(nf.strangers) || nf.conntrack.live(arrived, now) ||
		nf.match(nf.inbound, arrived.src, proto, srcPort) != ActionAccept ||
		arrived.dst.Is6() && nf.named(arrived.dst) != addrOf(nf.policy.OverlayIPv4) {
		return false
	}
	nf.putAnswerLocked(arrived, now, flags)
	return true
}

// evaluateInbound also reports whether conntrack, rather than a rule, let the packet in. Without a destination
// address the packet is taken to be for the node's own.
func (nf *NetstackFilter) evaluateInbound(srcVIP net.IP, srcPort uint16, dstVIP net.IP, destPort uint16, proto Protocol, flags TCPFlags) (bool, error) {
	nf.mu.RLock()
	defer nf.mu.RUnlock()
	if nf.policy == nil {
		return false, ErrNoPolicyLoaded
	}
	if dstVIP == nil {
		dstVIP = nf.policy.OverlayIPv4
	}
	arrived := flowOf(srcVIP, srcPort, dstVIP, destPort, proto)
	// Rules for this node cover its own IPv6 address and no other that a packet might name.
	if arrived.dst.Is6() && nf.named(arrived.dst) != addrOf(nf.policy.OverlayIPv4) {
		return false, fmt.Errorf("%w: %s is not an address of this node", ErrInboundDefaultDeny, arrived.dst)
	}

	// 1. The reply to a packet this node sent, while the rules still let it send there. A new connection is no reply.
	if !flags.opens() && nf.conntrack.live(arrived, time.Now()) &&
		nf.match(nf.outbound, arrived.src, proto, srcPort) == ActionAccept {
		return true, nil
	}

	// 2. The inbound rules.
	switch nf.match(nf.inbound, arrived.src, proto, destPort) {
	case ActionAccept:
		return false, nil
	case "":
		return false, fmt.Errorf("%w: %s -> :%d/%s", ErrInboundDefaultDeny, srcVIP.String(), destPort, proto)
	default:
		return false, fmt.Errorf("%w: %s -> :%d/%s", ErrInboundBlockedDrop, srcVIP.String(), destPort, proto)
	}
}

// recordSent notes the packet expected in return for one an outbound rule let out. Only its exact reverse is: a
// packet without ports, such as ICMP, is answered by one without ports.
//
// A packet in a flow the peer opened makes nothing expected: the peer's packets in it stay under the inbound rules,
// also when those change. A TCP connection stays the peer's while either end uses it, until this node opens a new one
// on the same ports. Without connections the same ports may be used from both ends, so once the rules refuse the peer,
// its flow is forgotten when it expires and a packet from this node then opens one of its own.
func (nf *NetstackFilter) recordSent(src net.IP, srcPort uint16, dst net.IP, dstPort uint16, proto Protocol, flags TCPFlags) {
	reverse := flowOf(dst, dstPort, src, srcPort, proto)
	now := time.Now()
	connection := reverse.isConnection()

	// The rules are matched before the lock that every packet waits for.
	refused := false
	if !connection {
		nf.mu.RLock()
		refused = nf.answers.live(reverse, now) &&
			nf.match(nf.inbound, reverse.src, proto, srcPort) != ActionAccept
		nf.mu.RUnlock()
	}

	nf.mu.Lock()
	defer nf.mu.Unlock()
	switch {
	case connection && flags.opens():
		nf.answers.forget(reverse)
	case nf.conntrack.live(reverse, now):
		// A flow this node opened stays its own, even if the peer's packets came in by a rule for a while.
	case nf.answers.live(reverse, now):
		if !refused {
			nf.putAnswerLocked(reverse, now, flags)
		}
		return
	case connection && flags != 0:
		// Nobody saw who opened it. If the rules let the peer, it counts as the peer's, and a later rule still ends it.
		if nf.match(nf.inbound, reverse.src, proto, srcPort) == ActionAccept {
			nf.putAnswerLocked(reverse, now, flags)
			return
		}
		if !now.Before(nf.strangers) {
			return
		}
	}
	nf.putLocked(nf.conntrack, reverse, now, flags)
}

// PurgeExpiredConntrack removes expired conntrack entries
func (nf *NetstackFilter) PurgeExpiredConntrack() {
	nf.mu.Lock()
	defer nf.mu.Unlock()
	nf.purgeExpiredLocked()
}

func (nf *NetstackFilter) purgeExpiredLocked() {
	now := time.Now()
	live := func(_ flow, expires time.Time) bool { return now.Before(expires) }
	for _, t := range []flows{nf.conntrack, nf.answers} {
		t.brief.Keep(live)
		t.lasting.Keep(live)
	}
}

// CanOpenTo reports whether the outbound rules would let this node open a connection
// to dst on at least one protocol and port, by the same first-match order
// EvaluateOutbound4Tuple applies. It records nothing, so it is safe to ask for every
// DNS answer. No policy loaded is default deny.
func (nf *NetstackFilter) CanOpenTo(dst net.IP) bool {
	policy := nf.GetPolicy()
	if policy == nil {
		return false
	}
	return anyAccepted(policy.OutboundRules, nf.namedIP(dst))
}

// CanBeOpenedBy is CanOpenTo for the inbound rules: whether src may open a connection
// to this node on at least one protocol and port.
func (nf *NetstackFilter) CanBeOpenedBy(src net.IP) bool {
	policy := nf.GetPolicy()
	if policy == nil {
		return false
	}
	return anyAccepted(policy.InboundRules, nf.namedIP(src))
}

// CanOpenPortTo is CanOpenTo for one protocol and port.
func (nf *NetstackFilter) CanOpenPortTo(dst net.IP, proto Protocol, port uint16) bool {
	policy := nf.GetPolicy()
	return policy != nil && firstMatch(policy.OutboundRules, nf.namedIP(dst), proto, port) == ActionAccept
}

// PortCanBeOpenedBy is CanBeOpenedBy for one protocol and port.
func (nf *NetstackFilter) PortCanBeOpenedBy(src net.IP, proto Protocol, port uint16) bool {
	policy := nf.GetPolicy()
	return policy != nil && firstMatch(policy.InboundRules, nf.namedIP(src), proto, port) == ActionAccept
}

func (nf *NetstackFilter) namedIP(ip net.IP) net.IP {
	nf.mu.RLock()
	defer nf.mu.RUnlock()
	return nf.named(addrOf(ip)).AsSlice()
}

// anyAccepted reports whether some (protocol, port) is accepted by the first rule that
// matches it, among the rules naming peer. A verdict only changes at a range boundary,
// so testing each boundary and the port after it covers every case.
func anyAccepted(rules []CompiledFilterRule, peer net.IP) bool {
	ports := map[uint16]bool{0: true, 1: true, 65535: true}
	for _, r := range rules {
		if !r.AllowedPeerVIP.Equal(peer) {
			continue
		}
		for _, pr := range r.PortRanges {
			ports[pr.Start], ports[pr.End] = true, true
			if pr.End < 65535 {
				ports[pr.End+1] = true
			}
		}
	}
	for _, proto := range []Protocol{ProtocolTCP, ProtocolUDP, ProtocolICMP} {
		for port := range ports {
			if firstMatch(rules, peer, proto, port) == ActionAccept {
				return true
			}
		}
	}
	return false
}

// firstMatch returns the action of the first rule naming peer that covers proto and
// port, or "" when none does.
func firstMatch(rules []CompiledFilterRule, peer net.IP, proto Protocol, port uint16) Action {
	for _, r := range rules {
		if !r.AllowedPeerVIP.Equal(peer) || (r.Protocol != ProtocolALL && r.Protocol != proto) {
			continue
		}
		for _, pr := range r.PortRanges {
			if pr.Matches(port) {
				return r.Action
			}
		}
	}
	return ""
}
