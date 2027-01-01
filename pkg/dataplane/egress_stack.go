package dataplane

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net"
	"net/netip"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"gvisor.dev/gvisor/pkg/buffer"
	"gvisor.dev/gvisor/pkg/tcpip"
	"gvisor.dev/gvisor/pkg/tcpip/header"
	"gvisor.dev/gvisor/pkg/tcpip/link/channel"
	"gvisor.dev/gvisor/pkg/tcpip/network/ipv4"
	"gvisor.dev/gvisor/pkg/tcpip/network/ipv6"
	"gvisor.dev/gvisor/pkg/tcpip/stack"
	"gvisor.dev/gvisor/pkg/tcpip/transport/udp"
	"gvisor.dev/gvisor/pkg/waiter"

	"github.com/sovereign/proxy/v4/pkg/dns"
	"github.com/sovereign/proxy/v4/third_party/gvisor-tcp/gonet"
	"github.com/sovereign/proxy/v4/third_party/gvisor-tcp/tcp"
)

// egressStack is the userspace exit: a gVisor stack of its own, separate from the one
// wireguard-go's netstack keeps unexported, that accepts any destination (promiscuous)
// and answers from any source (spoofing). A client's TCP connection or UDP flow ends in
// it, and a forwarder opens the matching socket on the host and copies both ways.
//
// Every packet that reaches inject has already passed EgressClient.Decide, so the
// forwarders dial what they are handed; the one rewrite is ExitDNS:53, which goes to
// this host's resolver instead.
type egressStack struct {
	s   *stack.Stack
	ep  *channel.Endpoint
	out func([]byte) bool

	// dnsUpstream answers ExitDNS for exit clients; SetEgress may replace it.
	dnsUpstream atomic.Pointer[netip.AddrPort]
	dial        func(ctx context.Context, network, address string) (net.Conn, error)

	// mesh answers ExitDNS:53 from a profile device (ADR 0034); exitClient says whether
	// a source address has an exit, and which kind. See meshdns.go.
	mesh       atomic.Pointer[MeshDNS]
	meshSlots  chan struct{}
	meshWaits  chan struct{} // answers that are ready and not yet due
	exitClient func(netip.Addr) (EgressVia, bool)
	// visibility returns, for a source device, the filter for the mesh names it may learn.
	visibility func(src netip.Addr) dns.Visible
	// isPass says whether a source device is a pass, which gets no names from outside.
	isPass func(src netip.Addr) bool
	// homeNames changes an answer from outside for a device that may open a service at a home address (ADR 0067).
	homeNames func(query, answer []byte, src netip.Addr, ask func([]byte) ([]byte, error)) []byte
	// away finds the address in the mesh that stands for one at home, for a device that may open something there.
	away func(src netip.Addr) func(netip.Addr) (netip.Addr, bool)

	// lan is set on the stack of a carrier of home networks (lan.go), and then takes every flow.
	lan *lanFlows
	// pages is set on the stack of a node with a door (page.go), which takes TCP and nothing else.
	pages *pageFlows

	closeOnce sync.Once
}

const (
	egressNIC         tcpip.NICID = 1
	egressDialTimeout             = 10 * time.Second
	egressUDPIdle                 = 60 * time.Second
	egressDNSIdle                 = 10 * time.Second
	egressMaxInFlight             = 1024
)

// egressTCPIdle is how long a connection may be quiet before its client is asked whether it is still there. A variable so
// that tests need not wait.
var egressTCPIdle = 4 * time.Minute

// newEgressStack builds the exit stack. out hands a packet the stack sends (a reply
// to a client) back towards wireguard-go and reports whether it was queued.
func newEgressStack(mtu int, dnsUpstream netip.AddrPort, out func([]byte) bool) (*egressStack, error) {
	s := stack.New(stack.Options{
		NetworkProtocols:   []stack.NetworkProtocolFactory{ipv4.NewProtocol, ipv6.NewProtocol},
		TransportProtocols: []stack.TransportProtocolFactory{tcp.NewProtocol, udp.NewProtocol},
	})
	sack := tcpip.TCPSACKEnabled(true)
	if err := s.SetTransportProtocolOption(tcp.ProtocolNumber, &sack); err != nil {
		return nil, errors.New(err.String())
	}
	// The other end is often a phone on a radio link (third_party/gvisor-tcp/PATCHES.md).
	measured := tcpip.CongestionControlOption(tcp.CCMeasured)
	if err := s.SetTransportProtocolOption(tcp.ProtocolNumber, &measured); err != nil {
		return nil, errors.New(err.String())
	}
	ep := channel.New(1024, uint32(mtu), "")
	if err := s.CreateNIC(egressNIC, ep); err != nil {
		return nil, errors.New(err.String())
	}
	if err := s.SetPromiscuousMode(egressNIC, true); err != nil {
		return nil, errors.New(err.String())
	}
	if err := s.SetSpoofing(egressNIC, true); err != nil {
		return nil, errors.New(err.String())
	}
	s.SetRouteTable([]tcpip.Route{
		{Destination: header.IPv4EmptySubnet, NIC: egressNIC},
		{Destination: header.IPv6EmptySubnet, NIC: egressNIC},
	})
	e := &egressStack{
		s:         s,
		ep:        ep,
		out:       out,
		meshSlots: make(chan struct{}, meshDNSMaxInFlight),
		meshWaits: make(chan struct{}, meshDNSMaxWaiting),
		dial:      (&net.Dialer{Timeout: egressDialTimeout}).DialContext,
	}
	e.dnsUpstream.Store(&dnsUpstream)
	ep.AddNotify(e)
	tcpFwd := tcp.NewForwarder(s, 0, egressMaxInFlight, e.handleTCP)
	s.SetTransportProtocolHandler(tcp.ProtocolNumber, tcpFwd.HandlePacket)
	udpFwd := udp.NewForwarder(s, e.handleUDP)
	s.SetTransportProtocolHandler(udp.ProtocolNumber, udpFwd.HandlePacket)
	return e, nil
}

// WriteNotify drains what the stack sent. It runs on the stack's send path, so out
// must not block: a full queue drops, as a router's output queue does.
func (e *egressStack) WriteNotify() {
	for {
		pkt := e.ep.Read()
		if pkt == nil {
			return
		}
		view := pkt.ToView()
		pkt.DecRef()
		e.out(view.AsSlice())
		view.Release()
	}
}

// inject hands the stack one packet a client sent. The bytes are copied: the caller's
// buffer belongs to wireguard-go.
func (e *egressStack) inject(raw []byte) {
	pkb := stack.NewPacketBuffer(stack.PacketBufferOptions{Payload: buffer.MakeWithData(append([]byte(nil), raw...))})
	defer pkb.DecRef()
	switch raw[0] >> 4 {
	case 4:
		e.ep.InjectInbound(header.IPv4ProtocolNumber, pkb)
	case 6:
		e.ep.InjectInbound(header.IPv6ProtocolNumber, pkb)
	}
}

func (e *egressStack) close() {
	e.closeOnce.Do(func() {
		e.s.Close()
		e.ep.Close()
	})
}

// target is where the host socket for a client flow goes.
func (e *egressStack) target(id stack.TransportEndpointID) (netip.AddrPort, bool) {
	dst, ok := netip.AddrFromSlice(id.LocalAddress.AsSlice())
	if !ok {
		return netip.AddrPort{}, false
	}
	dst = dst.Unmap()
	if dst == ExitDNS {
		up := e.upstream()
		if id.LocalPort != 53 || !up.IsValid() {
			return netip.AddrPort{}, false
		}
		return up, true
	}
	return netip.AddrPortFrom(dst, id.LocalPort), true
}

func (e *egressStack) upstream() netip.AddrPort {
	if p := e.dnsUpstream.Load(); p != nil {
		return *p
	}
	return netip.AddrPort{}
}

func (e *egressStack) handleTCP(r *tcp.ForwarderRequest) {
	if e.lan != nil {
		e.lan.handleTCP(r)
		return
	}
	if e.pages != nil {
		e.pages.handleTCP(r)
		return
	}
	id := r.ID()
	if e.isMeshDNS(id) {
		e.serveMeshTCP(r)
		return
	}
	dst, ok := e.target(id)
	if !ok {
		r.Complete(true)
		return
	}
	// Dial first: a destination that refuses or does not answer is answered with a
	// reset, as it would be on a direct connection, instead of an accepted connection
	// that then closes.
	ctx, cancel := context.WithTimeout(context.Background(), egressDialTimeout)
	host, err := e.dial(ctx, "tcp", dst.String())
	cancel()
	if err != nil {
		r.Complete(true)
		return
	}
	var wq waiter.Queue
	ep, tcpErr := r.CreateEndpoint(&wq)
	if tcpErr != nil {
		r.Complete(true)
		_ = host.Close()
		return
	}
	r.Complete(false)
	// A client that goes away without a word is noticed, and the connection to the internet it left behind ends.
	idle, every := tcpip.KeepaliveIdleOption(egressTCPIdle), tcpip.KeepaliveIntervalOption(egressTCPIdle/4)
	_ = ep.SetSockOpt(&idle)
	_ = ep.SetSockOpt(&every)
	ep.SocketOptions().SetKeepAlive(true)
	client := gonet.NewTCPConn(&wq, ep)
	go pipeTCP(client, host)
}

// pipeTCP copies both ways and half-closes each side when the other finishes sending. A side that breaks ends both: what
// the other still sends has nowhere to go.
func pipeTCP(client *gonet.TCPConn, host net.Conn) {
	done := make(chan struct{}, 2)
	stop := func() {
		_ = client.Close()
		_ = host.Close()
	}
	go func() {
		if _, err := io.Copy(host, client); err != nil {
			stop()
		} else if hc, ok := host.(interface{ CloseWrite() error }); ok {
			_ = hc.CloseWrite()
		}
		done <- struct{}{}
	}()
	go func() {
		if _, err := io.Copy(client, host); err != nil {
			stop()
		} else {
			_ = client.CloseWrite()
		}
		done <- struct{}{}
	}()
	<-done
	<-done
	stop()
}

func (e *egressStack) handleUDP(r *udp.ForwarderRequest) bool {
	if e.lan != nil {
		return e.lan.handleUDP(r)
	}
	if e.pages != nil {
		return false
	}
	id := r.ID()
	if e.isMeshDNS(id) {
		return e.serveMeshUDP(r)
	}
	dst, ok := e.target(id)
	if !ok {
		return false
	}
	var wq waiter.Queue
	ep, err := r.CreateEndpoint(&wq)
	if err != nil {
		return false
	}
	client := gonet.NewUDPConn(&wq, ep)
	idle := egressUDPIdle
	if dst == e.upstream() {
		idle = egressDNSIdle
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), egressDialTimeout)
		host, dialErr := e.dial(ctx, "udp", dst.String())
		cancel()
		if dialErr != nil {
			_ = client.Close()
			return
		}
		pipeUDP(client, host, idle)
	}()
	return true
}

// pipeUDP relays datagrams both ways until neither side has sent anything for idle.
func pipeUDP(client, host net.Conn, idle time.Duration) {
	var once sync.Once
	stop := func() {
		once.Do(func() {
			_ = client.Close()
			_ = host.Close()
		})
	}
	defer stop()
	var last atomic.Int64 // when a datagram last went either way
	last.Store(time.Now().UnixNano())
	// read waits for a datagram on one side for as long as the other side is in use.
	read := func(c net.Conn, buf []byte) (int, error) {
		for {
			_ = c.SetReadDeadline(time.Unix(0, last.Load()).Add(idle))
			n, err := c.Read(buf)
			if err == nil {
				last.Store(time.Now().UnixNano())
				return n, nil
			}
			var late net.Error
			if !errors.As(err, &late) || !late.Timeout() || time.Since(time.Unix(0, last.Load())) >= idle {
				return 0, err
			}
		}
	}
	go func() {
		defer stop()
		buf := make([]byte, 65535)
		for {
			n, err := read(host, buf)
			if err != nil {
				return
			}
			if _, err := client.Write(buf[:n]); err != nil {
				return
			}
		}
	}()
	buf := make([]byte, 65535)
	for {
		n, err := read(client, buf)
		if err != nil {
			return
		}
		if _, err := host.Write(buf[:n]); err != nil {
			return
		}
	}
}

// SystemResolver is the first nameserver of /etc/resolv.conf, port 53: the resolver
// the exit host itself uses, which answers ExitDNS. It reports false when there is
// none, and then a full-tunnel client of this exit has no DNS.
func SystemResolver() (netip.AddrPort, bool) {
	return resolverFrom("/etc/resolv.conf")
}

func resolverFrom(path string) (netip.AddrPort, bool) {
	f, err := os.Open(path)
	if err != nil {
		return netip.AddrPort{}, false
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) < 2 || fields[0] != "nameserver" {
			continue
		}
		addr, err := netip.ParseAddr(strings.SplitN(fields[1], "%", 2)[0])
		if err != nil {
			continue
		}
		return netip.AddrPortFrom(addr.Unmap(), 53), true
	}
	return netip.AddrPort{}, false
}
