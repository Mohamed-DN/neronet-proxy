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
	conntrack    *flowtable.Table[flow]
	conntrackTTL time.Duration
	// answers holds the flows an inbound rule let in, for a mesh node's own filter or,
	// at a gateway, a profile device's (ADR 0029): the node may answer them although no
	// outbound rule names the other end. Each is the flow as it arrived, by the peer that opened it.
	answers *flowtable.Table[flow]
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
		conntrack:    flowtable.New[flow](room),
		conntrackTTL: 120 * time.Second,
		answers:      flowtable.New[flow](room),
	}
}

// SetConntrackTTL configures the stateful connection tracking timeout
func (nf *NetstackFilter) SetConntrackTTL(ttl time.Duration) {
	nf.mu.Lock()
	defer nf.mu.Unlock()
	nf.conntrackTTL = ttl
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
func (nf *NetstackFilter) SetIPv6(ipv4Of map[netip.Addr]netip.Addr) {
	nf.mu.Lock()
	defer nf.mu.Unlock()
	nf.ruleAddress = ipv4Of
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
	return nf.conntrack.Len()
}

// EvaluateOutbound tests whether a client may initiate an outbound connection
func (nf *NetstackFilter) EvaluateOutbound(destVIP net.IP, proto Protocol, port uint16) error {
	return nf.EvaluateOutbound4Tuple(nil, 0, destVIP, port, proto)
}

// EvaluateOutbound4Tuple tests outbound connection and records 4-tuple conntrack state
func (nf *NetstackFilter) EvaluateOutbound4Tuple(srcVIP net.IP, srcPort uint16, destVIP net.IP, destPort uint16, proto Protocol) error {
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
		nf.recordSent(srcVIP, srcPort, destVIP, destPort, proto)
		return nil
	default:
		return fmt.Errorf("%w: %s:%d/%s", ErrOutboundBlockedDrop, destVIP.String(), destPort, proto)
	}
}

// EvaluateInbound tests whether an inbound packet/stream from a peer is permitted
func (nf *NetstackFilter) EvaluateInbound(srcVIP net.IP, srcPort uint16, destPort uint16, proto Protocol) error {
	_, err := nf.evaluateInbound(srcVIP, srcPort, nil, destPort, proto)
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
	byConntrack, err := nf.evaluateInbound(srcVIP, srcPort, dstVIP, destPort, proto)
	if err != nil || byConntrack {
		return err
	}
	arrived := flowOf(srcVIP, srcPort, dstVIP, destPort, proto)
	now := time.Now()
	nf.mu.Lock()
	nf.answers.Put(arrived, arrived.src, now, now.Add(nf.conntrackTTL))
	nf.mu.Unlock()
	return nil
}

// IsAnswer reports whether a packet this node sends, srcVIP:srcPort -> dstVIP:dstPort,
// is the reverse of a flow EvaluateInboundAnswerable accepted by rule, that has not
// expired and that the rules still accept.
func (nf *NetstackFilter) IsAnswer(srcVIP net.IP, srcPort uint16, dstVIP net.IP, dstPort uint16, proto Protocol) bool {
	arrived := flowOf(dstVIP, dstPort, srcVIP, srcPort, proto)
	nf.mu.RLock()
	defer nf.mu.RUnlock()
	return nf.answers.Live(arrived, time.Now()) &&
		nf.match(nf.inbound, arrived.src, proto, srcPort) == ActionAccept
}

// evaluateInbound also reports whether conntrack, rather than a rule, let the packet in. Without a destination
// address the packet is taken to be for the node's own.
func (nf *NetstackFilter) evaluateInbound(srcVIP net.IP, srcPort uint16, dstVIP net.IP, destPort uint16, proto Protocol) (bool, error) {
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

	// 1. The reply to a packet this node sent, while the rules still let it send there.
	if nf.conntrack.Live(arrived, time.Now()) &&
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
// also when those change. A TCP connection stays the peer's while either end uses it. Without connections the same
// ports may be used from both ends, so once the rules refuse the peer, its flow is forgotten when it expires and a
// packet from this node then opens one of its own.
func (nf *NetstackFilter) recordSent(src net.IP, srcPort uint16, dst net.IP, dstPort uint16, proto Protocol) {
	reverse := flowOf(dst, dstPort, src, srcPort, proto)
	now := time.Now()
	// A TCP packet without ports is a later fragment, which tells nothing about its connection.
	connection := proto == ProtocolTCP && (srcPort != 0 || dstPort != 0)

	// The rules are matched before the lock that every packet waits for.
	nf.mu.RLock()
	refused := !connection && nf.answers.Live(reverse, now) &&
		nf.match(nf.inbound, reverse.src, proto, srcPort) != ActionAccept
	nf.mu.RUnlock()

	nf.mu.Lock()
	defer nf.mu.Unlock()
	table := nf.conntrack
	// A flow this node opened stays its own, even if the peer's packets came in by a rule for a while.
	if !nf.conntrack.Live(reverse, now) && nf.answers.Live(reverse, now) {
		if refused {
			return
		}
		table = nf.answers
	}
	table.Put(reverse, reverse.src, now, now.Add(nf.conntrackTTL))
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
	nf.conntrack.Keep(live)
	nf.answers.Keep(live)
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
