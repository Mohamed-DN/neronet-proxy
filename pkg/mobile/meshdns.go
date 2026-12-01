package mobile

import (
	"context"
	"encoding/binary"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/net/dns/dnsmessage"

	"github.com/sovereign/proxy/v4/pkg/clientcore"
	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dns"
	"github.com/sovereign/proxy/v4/pkg/sockmark"
)

// resolverAddr is the DNS server the VpnService gives the system. Android sends the DNS of every app to the
// VPN's servers, and a packet to this address goes into the interface: the node reads it there and answers.
var resolverAddr = netip.MustParseAddr(clientcore.MeshResolverAddr)

// meshDNS answers the DNS queries that reach the interface. A mesh name is answered from the netmap in force,
// and an unknown one under a mesh domain is NXDOMAIN, never asked of any other resolver. Any other name is
// asked of the resolvers of the network the phone is on, through sockets kept out of the tunnel; with an exit
// chosen it is not answered here at all: the packet goes on through the tunnel, and the exit's resolver
// answers it, so that nothing is resolved around the exit.
type meshDNS struct {
	srv *dns.Server

	mu        sync.Mutex
	upstream  []string // host:port of the resolvers of the underlying network
	exit      atomic.Bool
	inflight  atomic.Int64
	dial      func(ctx context.Context, network, address string) (net.Conn, error)
	queries   atomic.Uint64
	forwarded atomic.Uint64
	maxAnswer atomic.Int64 // the longest answer one packet of the interface carries (MTU less the headers)
}

const maxInflight = 64

func newMeshDNS() *meshDNS {
	return &meshDNS{
		srv:  dns.NewServer(dns.Config{SingleAnswer: true}),
		dial: sockmark.Dialer().DialContext,
	}
}

// Sink is what the node calls with the mesh names of every netmap it applies.
func (d *meshDNS) Sink(doc *control.NetmapResponse, peers []control.NetmapPeer) {
	if doc == nil {
		// Nothing holds: every mesh name is unknown, and an unknown one is refused.
		d.srv.UpdateNetmap(control.NetmapSelf{}, nil, nil)
		return
	}
	d.srv.UpdateNetmap(doc.Self, peers, doc.DNS)
}

// SetUpstream names the resolvers of the underlying network, as "host" or "host:port" strings.
func (d *meshDNS) SetUpstream(servers []string) {
	var out []string
	for _, s := range servers {
		if s == "" {
			continue
		}
		if _, _, err := net.SplitHostPort(s); err != nil {
			s = net.JoinHostPort(s, "53")
		}
		out = append(out, s)
	}
	d.mu.Lock()
	d.upstream = out
	d.mu.Unlock()
}

func (d *meshDNS) upstreams() []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return append([]string(nil), d.upstream...)
}

// fit cuts an answer that would not go through the interface in one packet down to a header with the truncated
// bit set, which makes the asker try again some other way.
func (d *meshDNS) fit(ans []byte) []byte {
	max := int(d.maxAnswer.Load())
	if max == 0 || len(ans) <= max || len(ans) < 12 {
		return ans
	}
	cut := append([]byte(nil), ans[:12]...)
	cut[2] |= 0x02 // TC
	for i := 4; i < 12; i++ {
		cut[i] = 0
	}
	return cut
}

// SetExit says whether an exit is chosen: its resolver answers, not this one.
func (d *meshDNS) SetExit(on bool) { d.exit.Store(on) }

// handle looks at one packet read from the interface and reports whether it took it. A query to the mesh
// resolver is answered (a local answer at once, an upstream one in the background) through write; everything
// else is left to the node.
func (d *meshDNS) handle(pkt []byte, write func([]byte)) bool {
	src, dst, sport, dport, payload, ok := parseUDP4(pkt)
	if !ok || dst != resolverAddr || dport != 53 {
		return false
	}
	if d.exit.Load() {
		return false
	}
	d.queries.Add(1)
	query := append([]byte(nil), payload...)
	reply, forward := d.srv.AnswerFor(query, nil)
	if !forward {
		if reply != nil {
			write(buildUDP4(netip.AddrPortFrom(resolverAddr, 53), netip.AddrPortFrom(src, sport), d.fit(reply)))
		}
		return true
	}
	if d.inflight.Add(1) > maxInflight {
		d.inflight.Add(-1)
		return true // overloaded: a resolver that does not answer is retried by the system
	}
	go func() {
		defer d.inflight.Add(-1)
		d.forwarded.Add(1)
		ans := d.relay(query)
		if ans == nil {
			ans = servfail(query)
		}
		if ans != nil {
			write(buildUDP4(netip.AddrPortFrom(resolverAddr, 53), netip.AddrPortFrom(src, sport), d.fit(ans)))
		}
	}()
	return true
}

// relay asks the resolvers of the underlying network, in order.
func (d *meshDNS) relay(query []byte) []byte {
	for _, server := range d.upstreams() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		conn, err := d.dial(ctx, "udp", server)
		if err != nil {
			cancel()
			continue
		}
		_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
		buf := make([]byte, 4096)
		n := 0
		if _, err = conn.Write(query); err == nil {
			n, err = conn.Read(buf)
		}
		_ = conn.Close()
		cancel()
		if err == nil && n >= 12 && binary.BigEndian.Uint16(buf[:2]) == binary.BigEndian.Uint16(query[:2]) {
			return buf[:n]
		}
	}
	return nil
}

// servfail is the answer to a query nobody could answer.
func servfail(query []byte) []byte {
	var msg dnsmessage.Message
	if msg.Unpack(query) != nil || len(msg.Questions) == 0 {
		return nil
	}
	resp := dnsmessage.Message{
		Header:    dnsmessage.Header{ID: msg.ID, Response: true, OpCode: msg.OpCode, RecursionDesired: msg.RecursionDesired, RecursionAvailable: true, RCode: dnsmessage.RCodeServerFailure},
		Questions: msg.Questions[:1],
	}
	out, err := resp.Pack()
	if err != nil {
		return nil
	}
	return out
}

// parseUDP4 reads an IPv4 packet that carries one whole UDP datagram.
func parseUDP4(pkt []byte) (src, dst netip.Addr, sport, dport uint16, payload []byte, ok bool) {
	if len(pkt) < 28 || pkt[0]>>4 != 4 {
		return
	}
	ihl := int(pkt[0]&0x0f) * 4
	if ihl < 20 || len(pkt) < ihl+8 || pkt[9] != 17 {
		return
	}
	if pkt[6]&0x3f != 0 || pkt[7] != 0 { // a fragment: more of it follows, or it is not the first
		return
	}
	total := int(binary.BigEndian.Uint16(pkt[2:4]))
	if total < ihl+8 || total > len(pkt) {
		return
	}
	ulen := int(binary.BigEndian.Uint16(pkt[ihl+4 : ihl+6]))
	if ulen < 8 || ihl+ulen > total {
		return
	}
	src = netip.AddrFrom4([4]byte(pkt[12:16]))
	dst = netip.AddrFrom4([4]byte(pkt[16:20]))
	sport = binary.BigEndian.Uint16(pkt[ihl : ihl+2])
	dport = binary.BigEndian.Uint16(pkt[ihl+2 : ihl+4])
	return src, dst, sport, dport, pkt[ihl+8 : ihl+ulen], true
}

// buildUDP4 makes an IPv4 packet that carries one UDP datagram, with both checksums.
func buildUDP4(from, to netip.AddrPort, payload []byte) []byte {
	total := 20 + 8 + len(payload)
	b := make([]byte, total)
	b[0] = 0x45
	binary.BigEndian.PutUint16(b[2:4], uint16(total))
	binary.BigEndian.PutUint16(b[6:8], 0x4000) // don't fragment
	b[8] = 64
	b[9] = 17
	s4, d4 := from.Addr().As4(), to.Addr().As4()
	copy(b[12:16], s4[:])
	copy(b[16:20], d4[:])
	binary.BigEndian.PutUint16(b[10:12], checksum(b[:20], 0))
	binary.BigEndian.PutUint16(b[20:22], from.Port())
	binary.BigEndian.PutUint16(b[22:24], to.Port())
	binary.BigEndian.PutUint16(b[24:26], uint16(8+len(payload)))
	copy(b[28:], payload)
	// The pseudo-header: both addresses, the protocol and the datagram's length.
	pseudo := uint32(0)
	for i := 0; i < 4; i += 2 {
		pseudo += uint32(binary.BigEndian.Uint16(s4[i:])) + uint32(binary.BigEndian.Uint16(d4[i:]))
	}
	pseudo += 17 + uint32(8+len(payload))
	c := checksum(b[20:], pseudo)
	if c == 0 {
		c = 0xffff
	}
	binary.BigEndian.PutUint16(b[26:28], c)
	return b
}

// checksum is the Internet checksum of data, starting from a sum already made.
func checksum(data []byte, sum uint32) uint16 {
	for i := 0; i+1 < len(data); i += 2 {
		sum += uint32(binary.BigEndian.Uint16(data[i:]))
	}
	if len(data)%2 == 1 {
		sum += uint32(data[len(data)-1]) << 8
	}
	for sum>>16 != 0 {
		sum = sum&0xffff + sum>>16
	}
	return ^uint16(sum)
}
