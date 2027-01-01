package dataplane

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net/netip"
	"time"

	"gvisor.dev/gvisor/pkg/tcpip/stack"
	"gvisor.dev/gvisor/pkg/tcpip/transport/udp"
	"gvisor.dev/gvisor/pkg/waiter"

	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/dns"
	"github.com/sovereign/proxy/v4/third_party/gvisor-tcp/gonet"
	"github.com/sovereign/proxy/v4/third_party/gvisor-tcp/tcp"
)

// Mesh names for profile devices (ADR 0034).
//
// A stock WireGuard app has no resolver of its own for mesh names, so the gateway
// answers them at ExitDNS (100.100.100.100), port 53, UDP and TCP, for every profile
// device it serves, exit or not. The address lives only in the gateway's userspace
// stack (egress_stack.go): a packet reaches it after wireguard-go authenticated the
// sending device, and nothing listens on the host's network.
//
// What a query meets, in order:
//
//   - MeshDNS.Answer decides first, for every profile device. A mesh name is answered
//     from the netmap and an unknown mesh name is NXDOMAIN; neither is ever forwarded.
//     A name the asking device's policy would not let it reach is NXDOMAIN too, the
//     same bytes as an unknown name (ADR 0034 phase 3).
//   - a pass (ADR 0090) gets no other name here: REFUSED, whatever exit it has. The rest is for the other devices.
//   - a name of the home (ADR 0105, home_names.go) goes to the resolver of the home and to nobody else, whatever exit the
//     device has. Over TCP that does not hold for a mesh exit, see below.
//   - a name outside the mesh meets MeshDNS.Filter (ADR 0072, name_filter.go): one that is blocked is answered here, and
//     the filter of the home, where there is one, is asked instead of the resolvers below.
//   - anything else from a device without an exit goes to MeshDNS.Upstream.
//   - an answer from outside with the home address of a service is changed to one of the
//     mesh for a device that may open the service (ADR 0067, service_home.go).
//   - for a device with an exit, a single-label name that is not a mesh name is not
//     answered here either: it goes to the exit's resolver, so `printer` on the LAN
//     behind the exit resolves. Mesh names, hidden ones included, stay local.
//   - anything else from a device with an exit goes to the exit's resolver (ADR 0032),
//     never to MeshDNS.Upstream: a device that chose an exit must not resolve around it.
//     For an exit on this host that is the resolver SetEgress was given (SERVFAIL if
//     none). For a mesh exit the gateway cannot ask that resolver itself, so it answers
//     mesh names only for UDP queries, which it can read before relaying; those it
//     does not answer, and every TCP query, are relayed to the exit unchanged.
//
// With no MeshDNS installed a non-exit device's packet to ExitDNS meets the forwarding
// policy as any other packet and is dropped, which is what happened before.

// MeshDNS is the resolver a gateway installs with SetMeshDNS.
type MeshDNS struct {
	// Answer evaluates one packed query for one asker. reply is nil for bytes that are
	// not a query to answer. forward true says the name is not the mesh's and reply is
	// only the fallback if the query cannot be relayed. visible, when not nil, says
	// whether the asker's policy lets it learn that an address exists; a name whose
	// addresses are all hidden is answered NXDOMAIN like an unknown one (see
	// nameVisibility). dns.Server.AnswerFor has this shape.
	Answer func(query []byte, visible dns.Visible) (reply []byte, forward bool)
	// AnswerExit is Answer for a device that has an exit: it also forwards a single-label
	// name that is not the mesh's, so the exit's resolver can answer a LAN name such as
	// `printer`. Nil means Answer is used for those devices too. dns.Server.AnswerForExit.
	AnswerExit func(query []byte, visible dns.Visible) (reply []byte, forward bool)
	// Upstream is the resolver for names outside the mesh. Invalid means none: the
	// device then gets SERVFAIL for them.
	Upstream netip.AddrPort
	// Filter is what decides about names outside the mesh (ADR 0072), asked for each query. Nil lets every one through.
	Filter func() NameFilter
	// Home are the names that a resolver in the home answers (ADR 0105), asked for each query. Nil means none.
	Home func() *HomeNames
}

// answerer picks the function that decides a query for a device that has (or has not) an exit.
func (m *MeshDNS) answerer(hasExit bool) func([]byte, dns.Visible) ([]byte, bool) {
	if hasExit && m.AnswerExit != nil {
		return m.AnswerExit
	}
	return m.Answer
}

const (
	meshDNSMaxInFlight = 256
	meshDNSMaxWaiting  = 4096
	meshDNSIdle        = 10 * time.Second
	meshDNSUpstreamTO  = 3 * time.Second
	meshDNSMaxMessage  = 65535
)

// SetMeshDNS installs, replaces or (with nil) removes the mesh resolver. It builds the
// userspace stack the first time one is installed.
func (d *Device) SetMeshDNS(m *MeshDNS) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed {
		return ErrClosed
	}
	f := d.filter
	if m == nil {
		f.meshDNS.Store(nil)
		if es := f.egressStack.Load(); es != nil {
			es.mesh.Store(nil)
		}
		return nil
	}
	if m.Answer == nil {
		return errors.New("dataplane: MeshDNS without an Answer function")
	}
	es := f.egressStack.Load()
	if es == nil {
		var err error
		es, err = newEgressStack(d.mtu, netip.AddrPort{}, f.enqueueOriginated)
		if err != nil {
			return fmt.Errorf("dataplane: userspace stack for mesh names: %w", err)
		}
		es.exitClient = f.exitVia
		es.visibility, es.homeNames, es.away, es.isPass = f.nameVisibility, f.homeNames, f.awayFor, f.isPass
		f.egressStack.Store(es)
	}
	es.mesh.Store(m)
	f.meshDNS.Store(m)
	f.wakeIfDirect()
	return nil
}

// nameVisibility returns the filter for the mesh names a profile device may learn: a
// target is visible when the forwarding policy would let the device open a connection
// to it on some protocol and port (ForwardTable.CanOpen, the check Decide builds on),
// and always when it is the device's own address. The gateway's own address is
// exempted in pkg/dns, which knows it. A thing in a home network is visible to
// who may use it, and a service (ADR 0062) to who may open its own port: another one on the same device is not enough. The
// table is read at each query, so a netmap that changes the policy changes the answer to the next query.
func (f *filteredTUN) nameVisibility(src netip.Addr) dns.Visible {
	src = src.Unmap()
	return func(target netip.Addr, door *dns.Door) bool {
		target = target.Unmap()
		if door != nil {
			return target == src || f.forward.Load().CanOpenPort(src, target, acl.Protocol(door.Protocol), door.Port)
		}
		return target == src || f.forward.Load().CanOpen(src, target) || f.lanTable().shows(src, target)
	}
}

func (f *filteredTUN) isPass(src netip.Addr) bool { return f.forward.Load().IsPass(src) }

// exitVia reports whether a client address has an exit selected, and which kind.
func (f *filteredTUN) exitVia(a netip.Addr) (EgressVia, bool) {
	t := f.egress.Load()
	if t == nil {
		return EgressNone, false
	}
	c, ok := t.Client(a)
	if !ok {
		return EgressNone, false
	}
	return c.Via, true
}

// meshDNSWrite takes a decrypted packet to ExitDNS:53 from a profile device and hands it
// to the stack. It reports whether it took the packet.
func (f *filteredTUN) meshDNSWrite(raw []byte, pkt Packet) bool {
	if pkt.Dst.Unmap() != ExitDNS || pkt.DstPort != 53 || pkt.Fragment {
		return false
	}
	if pkt.Protocol != ProtoTCP && pkt.Protocol != ProtoUDP {
		return false
	}
	ft := f.forward.Load()
	if ft == nil {
		return false
	}
	src := pkt.Src.Unmap()
	if _, profile := ft.devices[src]; !profile {
		return false
	}
	es := f.egressStack.Load()
	if es == nil {
		return false
	}
	if t := f.egress.Load(); t != nil && !ft.IsPass(src) {
		if c, ok := t.Client(src); ok {
			return f.meshDNSExitWrite(raw, pkt, c, es)
		}
	}
	es.inject(raw)
	return true
}

// meshDNSExitWrite is meshDNSWrite for a device that has an exit. It takes the packet
// only when the mesh resolver may answer it; otherwise the exit path handles it as it
// always did.
func (f *filteredTUN) meshDNSExitWrite(raw []byte, pkt Packet, c *EgressClient, es *egressStack) bool {
	if c.Decide(pkt) != nil {
		return false // the exit path drops it and counts the drop
	}
	switch c.Via {
	case EgressLocal:
		es.inject(raw)
		f.egressed.Add(1)
		return true
	case EgressMesh:
		m := es.mesh.Load()
		if m == nil || pkt.Protocol != ProtoUDP || pkt.Version != 4 {
			return false
		}
		query := udpPayloadV4(raw)
		if query == nil {
			return false
		}
		reply, forward := m.answerer(true)(query, f.nameVisibility(pkt.Src))
		if reply != nil && (!forward || m.homeNamesNow().owns(query)) {
			es.inject(raw)
			return true
		}
	}
	return false
}

// udpPayloadV4 returns the UDP payload of an IPv4 packet that ParsePacket accepted, or nil.
func udpPayloadV4(raw []byte) []byte {
	if len(raw) < 28 {
		return nil
	}
	ihl := int(raw[0]&0x0f) * 4
	total := int(binary.BigEndian.Uint16(raw[2:4]))
	if ihl < 20 || total > len(raw) || ihl+8 > total {
		return nil
	}
	return raw[ihl+8 : total]
}

// isMeshDNS reports whether a flow that reached the stack is a mesh name query.
func (e *egressStack) isMeshDNS(id stack.TransportEndpointID) bool {
	if e.mesh.Load() == nil || id.LocalPort != 53 {
		return false
	}
	dst, ok := netip.AddrFromSlice(id.LocalAddress.AsSlice())
	if !ok || dst.Unmap() != ExitDNS {
		return false
	}
	return true
}

// exitOf says whether the flow's source has an exit, and which kind.
func (e *egressStack) exitOf(id stack.TransportEndpointID) (EgressVia, bool) {
	if e.exitClient == nil {
		return EgressNone, false
	}
	src, ok := netip.AddrFromSlice(id.RemoteAddress.AsSlice())
	if !ok {
		return EgressNone, false
	}
	return e.exitClient(src.Unmap())
}

// visibleTo is the name filter for a flow's source. With no policy source it fails
// closed: nothing is visible.
func (e *egressStack) visibleTo(src netip.Addr) dns.Visible {
	if e.visibility == nil {
		return func(netip.Addr, *dns.Door) bool { return false }
	}
	return e.visibility(src)
}

// sourceOf is the flow's source address.
func sourceOf(id stack.TransportEndpointID) netip.Addr {
	src, _ := netip.AddrFromSlice(id.RemoteAddress.AsSlice())
	return src.Unmap()
}

func (e *egressStack) serveMeshUDP(r *udp.ForwarderRequest) bool {
	src := sourceOf(r.ID())
	via, viaExit := e.exitOf(r.ID())
	var wq waiter.Queue
	ep, err := r.CreateEndpoint(&wq)
	if err != nil {
		return false
	}
	client := gonet.NewUDPConn(&wq, ep)
	go func() {
		defer client.Close()
		buf := make([]byte, meshDNSMaxMessage)
		for {
			_ = client.SetReadDeadline(time.Now().Add(meshDNSIdle))
			n, err := client.Read(buf)
			if err != nil {
				return
			}
			query := append([]byte(nil), buf[:n]...)
			select {
			case e.meshSlots <- struct{}{}:
			default:
				continue // overloaded: a stub resolver retries
			}
			go func() {
				reply, due := e.meshReply(query, src, false, via, viaExit)
				<-e.meshSlots
				if reply != nil && e.waitUntil(due) {
					_, _ = client.Write(reply)
				}
			}()
		}
	}()
	return true
}

func (e *egressStack) serveMeshTCP(r *tcp.ForwarderRequest) {
	src := sourceOf(r.ID())
	via, viaExit := e.exitOf(r.ID())
	var wq waiter.Queue
	ep, tcpErr := r.CreateEndpoint(&wq)
	if tcpErr != nil {
		r.Complete(true)
		return
	}
	r.Complete(false)
	conn := gonet.NewTCPConn(&wq, ep)
	go func() {
		defer conn.Close()
		var lenBuf [2]byte
		for {
			_ = conn.SetReadDeadline(time.Now().Add(meshDNSIdle))
			if _, err := io.ReadFull(conn, lenBuf[:]); err != nil {
				return
			}
			query := make([]byte, binary.BigEndian.Uint16(lenBuf[:]))
			if _, err := io.ReadFull(conn, query); err != nil {
				return
			}
			select {
			case e.meshSlots <- struct{}{}:
			default:
				return
			}
			reply, due := e.meshReply(query, src, true, via, viaExit)
			<-e.meshSlots
			if reply == nil {
				continue
			}
			if !e.waitUntil(due) {
				return
			}
			out := make([]byte, 2+len(reply))
			binary.BigEndian.PutUint16(out, uint16(len(reply)))
			copy(out[2:], reply)
			_ = conn.SetWriteDeadline(time.Now().Add(meshDNSIdle))
			if _, err := conn.Write(out); err != nil {
				return
			}
		}
	}()
}

// waitUntil holds an answer until it is due. It waits outside the places for questions, which all devices share: one
// device that asks for many names which are not there must not take the names from the others. It is false when too many
// answers wait already.
func (e *egressStack) waitUntil(due time.Time) bool {
	wait := time.Until(due)
	if wait <= 0 {
		return true
	}
	select {
	case e.meshWaits <- struct{}{}:
	default:
		return false
	}
	time.Sleep(wait)
	<-e.meshWaits
	return true
}

// meshReply answers one query: from the netmap, or for a name outside the mesh from the
// upstream resolver, or, for a device that has an exit, from the exit's. It returns nil
// when there is nothing to send, and the moment before which the answer must not leave.
func (e *egressStack) meshReply(query []byte, src netip.Addr, overTCP bool, via EgressVia, viaExit bool) ([]byte, time.Time) {
	var atOnce time.Time
	m := e.mesh.Load()
	if m == nil {
		return nil, atOnce
	}
	if len(query) >= 12 && binary.BigEndian.Uint16(query[4:]) != 1 {
		return malformed(query), atOnce // the filter looks at one question, a resolver outside could answer another
	}
	reply, forward := m.answerer(viaExit)(query, e.visibleTo(src))
	if reply == nil || !forward {
		return reply, atOnce
	}
	if e.isPass != nil && e.isPass(src) {
		return refusal(query), atOnce
	}
	network := "udp"
	if overTCP {
		network = "tcp"
	}
	if h := m.homeNamesNow(); h.owns(query) {
		return e.answerHome(h, query, network, src)
	}
	var filter NameFilter
	if m.Filter != nil {
		filter = m.Filter()
	}
	if filter.blocks(query) {
		return blockedAnswer(query), atOnce
	}
	upstream := m.Upstream
	if viaExit {
		// Never the gateway's own resolver: the device chose to resolve where it exits.
		upstream = netip.AddrPort{}
		if via == EgressLocal {
			upstream = e.upstream()
		}
	}
	ask := func(query []byte) ([]byte, error) {
		if filter.Own != nil {
			if answer, ok := e.askOwn(filter.Own, network, query); ok {
				return answer, nil
			}
		}
		if !upstream.IsValid() {
			return nil, errNoResolver
		}
		return e.relay(network, upstream, query, meshDNSUpstreamTO)
	}
	answer, err := ask(query)
	if err != nil {
		return servfail(query), atOnce
	}
	if filter.hides(query, answer) {
		return blockedAnswer(query), atOnce
	}
	if e.homeNames != nil {
		return e.homeNames(query, answer, src, ask), atOnce
	}
	return answer, atOnce
}

var errNoResolver = errors.New("dataplane: no resolver for names outside the mesh")

// relay sends one query to a resolver and returns its answer, if it comes within the time given.
func (e *egressStack) relay(network string, up netip.AddrPort, query []byte, within time.Duration) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), within)
	defer cancel()
	c, err := e.dial(ctx, network, up.String())
	if err != nil {
		return nil, err
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(within))
	if network == "tcp" {
		out := make([]byte, 2+len(query))
		binary.BigEndian.PutUint16(out, uint16(len(query)))
		copy(out[2:], query)
		if _, err := c.Write(out); err != nil {
			return nil, err
		}
		var lenBuf [2]byte
		if _, err := io.ReadFull(c, lenBuf[:]); err != nil {
			return nil, err
		}
		reply := make([]byte, binary.BigEndian.Uint16(lenBuf[:]))
		if _, err := io.ReadFull(c, reply); err != nil {
			return nil, err
		}
		return reply, nil
	}
	if _, err := c.Write(query); err != nil {
		return nil, err
	}
	buf := make([]byte, meshDNSMaxMessage)
	n, err := c.Read(buf)
	if err != nil {
		return nil, err
	}
	return buf[:n], nil
}

// malformed says that a query cannot be understood (FORMERR), as RFC 9619 asks for one without exactly one question.
func malformed(query []byte) []byte {
	return append([]byte{query[0], query[1], 0x80 | query[2]&0x79, 1}, make([]byte, 8)...)
}

// refusal says that this resolver does not answer such a name for the asker (REFUSED).
func refusal(query []byte) []byte {
	out := servfail(query)
	if end, _ := dnsQuestion(query); end > 0 {
		out = noRecords(query[:end])
	}
	if out != nil {
		out[3] = 5
	}
	return out
}

// servfail turns a query into a SERVFAIL answer, or nil if it has no header.
func servfail(query []byte) []byte {
	if len(query) < 12 {
		return nil
	}
	out := append([]byte(nil), query...)
	out[2] = 0x80 | (query[2] & 0x79) // QR=1, keep opcode and RD
	out[3] = 0x80 | 2                 // RA, RCODE 2
	for i := 6; i < 12; i++ {
		out[i] = 0 // no answer, authority or additional records
	}
	return out
}
