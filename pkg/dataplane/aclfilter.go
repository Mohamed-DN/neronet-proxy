package dataplane

import (
	"errors"
	"net"
	"net/netip"
	"sync"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
)

// ACLFilter enforces the compiled policy the control plane already delivers on the
// packets crossing the tunnel.
//
// The node has loaded that policy since before this package existed and never
// applied it to anything: pkg/acl was evaluated by nobody on the traffic path. This
// is the adapter that puts it there, at the only point where every packet of both
// directions is in plaintext.
type ACLFilter struct {
	nf *acl.NetstackFilter

	// The flows of a node that sends its internet traffic through a mesh exit (acl.NetstackFilter.ExitRoute):
	// TCP and UDP to a public address leave, and only the replies to those flows come back.
	xm    sync.Mutex
	xflow map[exitFlow]time.Time
	xnext time.Time

	// now is the clock; nil means time.Now. A test sets it.
	now func() time.Time
}

type exitFlow struct {
	local, remote         netip.Addr
	localPort, remotePort uint16
	proto                 uint8
}

const exitFlowTTL = 120 * time.Second

// maxExitFlows bounds the flow table: a local process that opens connections to public addresses as fast as it can
// would otherwise grow it for as long as the flows live (exitFlowTTL).
var maxExitFlows = 65536

// ErrExitFlowTableFull is why a new flow to the internet is dropped when the table is full of live flows.
var ErrExitFlowTableFull = errors.New("dataplane: too many live flows through the exit; this one is dropped")

// NewACLFilter wraps the filter the node keeps in sync with the control plane.
// Passing nil is a programming error rather than a permissive default: a filter
// that allows everything must be requested by leaving Config.Filter nil.
func NewACLFilter(nf *acl.NetstackFilter) *ACLFilter {
	if nf == nil {
		panic("dataplane: NewACLFilter called with a nil ACL filter")
	}
	return &ACLFilter{nf: nf}
}

// Outbound applies the sender-side check.
//
// The node may answer a flow its inbound rules let in although no outbound rule names
// the other end: a one-way allow-list rule (the phone may open this node's port)
// compiles to an inbound entry here and nothing in the outbound rules, and without
// this the node's answers would meet default deny. A DROP rule gives way too: it says
// that the node may not open connections, not that it must leave the ones it was
// allowed to accept without an answer; to end those, drop them where they arrive. This
// is the rule the profile gateway applies to a device's answers (forward.go).
func (f *ACLFilter) Outbound(p Packet) error {
	if f.nf.ExitRoute() && exitDestination(p) {
		return f.noteExitFlow(p)
	}
	src, dst, proto := toNetIP(p.Src), toNetIP(p.Dst), toACLProtocol(p.Protocol)
	return outboundOrAnswer(f.nf, p, src, dst, proto)
}

// outboundOrAnswer applies the outbound rules of nf, or lets p out as the answer to a flow its inbound rules accepted.
// The first packet of a connection is no answer.
func outboundOrAnswer(nf *acl.NetstackFilter, p Packet, src, dst net.IP, proto acl.Protocol) error {
	err := nf.EvaluateOutboundPacket(src, p.SrcPort, dst, p.DstPort, proto, p.TCPFlags)
	mayAnswer := errors.Is(err, acl.ErrOutboundDefaultDeny)
	if errors.Is(err, acl.ErrOutboundBlockedDrop) {
		// Against a DROP the packet has to show what it is.
		switch p.Protocol {
		case ProtoTCP:
			mayAnswer = p.TCPFlags != 0
		case ProtoUDP, ProtoICMPv4, ProtoICMPv6:
			mayAnswer = true
		}
	}
	if mayAnswer && nf.IsAnswerPacket(src, p.SrcPort, dst, p.DstPort, proto, p.TCPFlags) {
		return nil
	}
	return err
}

// Inbound applies the receiver-side check, which is the authoritative one. A packet a
// rule (not conntrack) accepts makes its exact reverse an answer Outbound lets out for
// as long as the flow keeps arriving; deleting the rule or writing a DROP for it drops
// the flow's next packet here.
func (f *ACLFilter) Inbound(p Packet) error {
	if f.nf.ExitRoute() && f.exitAnswer(p) {
		return nil
	}
	return f.nf.EvaluateInboundPacket(
		toNetIP(p.Src), p.SrcPort,
		toNetIP(p.Dst), p.DstPort,
		toACLProtocol(p.Protocol), p.TCPFlags,
	)
}

// exitDestination says whether a packet leaving this node is internet traffic for the exit it chose: TCP or UDP
// to an address that is neither the mesh's, nor private, nor the exit's own host, or the exit's resolver on port
// 53. The exit repeats these checks and applies the organisation's internet rules; this end only keeps what
// is not internet out of the exit's path. An unusable exit has no peer to carry the packet, so none leaves.
func exitDestination(p Packet) bool {
	if p.Fragment || (p.Protocol != ProtoTCP && p.Protocol != ProtoUDP) {
		return false
	}
	dst := p.Dst.Unmap()
	if dst == ExitDNS {
		return p.DstPort == 53
	}
	return !blockedDestination(dst, false)
}

// noteExitFlow records a flow to the internet so that its replies are let in. At the cap the expired flows are swept;
// if the table is still full of live flows a new flow is refused (the packet is dropped) and nothing live is evicted.
// A packet of a flow already in the table only refreshes it.
func (f *ACLFilter) noteExitFlow(p Packet) error {
	now := time.Now()
	if f.now != nil {
		now = f.now()
	}
	key := exitFlow{p.Src.Unmap(), p.Dst.Unmap(), p.SrcPort, p.DstPort, p.Protocol}
	f.xm.Lock()
	defer f.xm.Unlock()
	if f.xflow == nil {
		f.xflow = make(map[exitFlow]time.Time)
	}
	if now.After(f.xnext) {
		f.sweepLocked(now)
		f.xnext = now.Add(exitFlowTTL / 4)
	}
	if _, known := f.xflow[key]; !known && len(f.xflow) >= maxExitFlows {
		f.sweepLocked(now)
		if len(f.xflow) >= maxExitFlows {
			return ErrExitFlowTableFull
		}
	}
	f.xflow[key] = now.Add(exitFlowTTL)
	return nil
}

func (f *ACLFilter) sweepLocked(now time.Time) {
	for k, exp := range f.xflow {
		if now.After(exp) {
			delete(f.xflow, k)
		}
	}
}

// exitAnswer says whether a packet that arrived is the reply to a flow this node sent to the internet. A reply keeps the
// flow, so that a connection on which only the other side speaks (a push channel, a download) stays open.
func (f *ACLFilter) exitAnswer(p Packet) bool {
	if p.Fragment {
		return false
	}
	f.xm.Lock()
	defer f.xm.Unlock()
	key := exitFlow{p.Dst.Unmap(), p.Src.Unmap(), p.DstPort, p.SrcPort, p.Protocol}
	exp, ok := f.xflow[key]
	now := time.Now()
	if f.now != nil {
		now = f.now()
	}
	if !ok || !now.Before(exp) {
		return false
	}
	f.xflow[key] = now.Add(exitFlowTTL)
	return true
}

func toNetIP(a netip.Addr) net.IP {
	if !a.IsValid() {
		return nil
	}
	return net.IP(a.AsSlice())
}

// toACLProtocol maps an IP protocol number onto the vocabulary pkg/acl compiles
// rules in. An unrecognised protocol maps to ALL, which matches only a rule that
// was written to cover every protocol; it never invents a TCP or UDP match.
func toACLProtocol(proto uint8) acl.Protocol {
	switch proto {
	case ProtoTCP:
		return acl.ProtocolTCP
	case ProtoUDP:
		return acl.ProtocolUDP
	case ProtoICMPv4, ProtoICMPv6:
		return acl.ProtocolICMP
	default:
		return acl.ProtocolALL
	}
}
