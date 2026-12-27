package dataplane

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"gvisor.dev/gvisor/pkg/tcpip"
	"gvisor.dev/gvisor/pkg/tcpip/header"

	"github.com/sovereign/proxy/v4/pkg/acl"
)

// A phone reaches a page through its gateway. The door is told who comes for what, and every connection ends when the
// access does.
func TestAPageIsOpenedByTheDoorForWhoMay(t *testing.T) {
	tr := newTriangle(t, devicePolicy(deviceAddr, []acl.CompiledFilterRule{rule(meshAddr, acl.ProtocolTCP, 2342, acl.ActionAccept)}, nil), true)
	at := netip.MustParseAddrPort(serviceAt + ":443")
	table := services(t, ServiceAddress{Proto: ProtoTCP, At: at, Node: netip.MustParseAddrPort(meshAddr + ":2342"), Page: "photos"})
	there := tr.n.peerEntry()
	there.AllowedIPs = append(there.AllowedIPs, prefix32(serviceAt))
	phone := tr.d.peerEntry()
	phone.PresharedKey, phone.Endpoint = testPSK, ""
	if err := tr.g.dev.SetPeers([]Peer{there, phone}); err != nil {
		t.Fatal(err)
	}
	tr.g.dev.SetServices(table(gwAddr))

	var may atomic.Bool
	may.Store(true)
	var mu sync.Mutex
	doors := 0
	if err := tr.n.dev.SetDoorway(&Doorway{
		May: func(from netip.Addr, s ServiceAddress, _ bool) bool {
			return may.Load() && from == netip.MustParseAddr(deviceAddr) && s.Node.Port() == 2342
		},
		Bring: func(_ context.Context, v PageVisit) (net.Conn, error) {
			from, page := v.From, v.Page
			ours, theirs := net.Pipe()
			mu.Lock()
			doors++
			mu.Unlock()
			if v.Plain {
				page += " without https"
			}
			go func() {
				defer func() { _ = theirs.Close() }()
				in := bufio.NewReader(theirs)
				for {
					line, err := in.ReadString('\n')
					if err != nil {
						return
					}
					_, _ = fmt.Fprintf(theirs, "%s for %s: %s", from, page, line)
				}
			}()
			return ours, nil
		},
	}); err != nil {
		t.Fatal(err)
	}
	tr.n.dev.SetServices(table(meshAddr))

	open := func(total time.Duration) (net.Conn, *bufio.Reader, error) {
		err := errors.New("not tried")
		for end := time.Now().Add(total); time.Now().Before(end); {
			ctx, stop := context.WithTimeout(context.Background(), 2*time.Second)
			var c net.Conn
			c, err = tr.d.dev.DialContext(ctx, "tcp", at.String())
			stop()
			if err == nil {
				return c, bufio.NewReader(c), nil
			}
		}
		return nil, nil, err
	}
	ask := func(c net.Conn, r *bufio.Reader) (string, error) {
		_ = c.SetDeadline(time.Now().Add(3 * time.Second))
		if _, err := io.WriteString(c, "hello\n"); err != nil {
			return "", err
		}
		return r.ReadString('\n')
	}
	c, r, err := open(12 * time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	if got, err := ask(c, r); got != deviceAddr+" for photos: hello\n" {
		t.Fatalf("%q, %v", got, err)
	}
	if got, err := said(tr.d.dev, serviceAt+":2342", 2*time.Second); err == nil {
		t.Errorf("another port of the page answers %q", got)
	}

	ctx, stop := context.WithTimeout(context.Background(), 5*time.Second)
	plain, err := tr.d.dev.DialContext(ctx, "tcp", serviceAt+":80")
	stop()
	if err != nil {
		t.Fatal(err)
	}
	if got, err := ask(plain, bufio.NewReader(plain)); got != deviceAddr+" for photos without https: hello\n" {
		t.Errorf("at the port of http: %q, %v", got, err)
	}
	_ = plain.Close()

	// Asked again with nothing changed, it stays.
	tr.n.dev.JudgePages()
	if got, err := ask(c, r); got == "" {
		t.Fatalf("a connection that may stay was closed: %v", err)
	}
	// The address goes to another page that the phone may open too: what is open was for the first one.
	other := services(t, ServiceAddress{Proto: ProtoTCP, At: at, Node: netip.MustParseAddrPort(meshAddr + ":2342"), Page: "notes"})
	tr.n.dev.SetServices(other(meshAddr))
	var late net.Error
	_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
	if _, err := r.ReadByte(); err == nil || errors.As(err, &late) && late.Timeout() {
		t.Errorf("a connection to one page went on at the address of another: %v", err)
	}
	if c, r, err = open(3 * time.Second); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	if got, err := ask(c, r); got != deviceAddr+" for notes: hello\n" {
		t.Fatalf("%q, %v", got, err)
	}
	may.Store(false)
	tr.n.dev.JudgePages()
	_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
	if _, err := r.ReadByte(); err == nil || errors.As(err, &late) && late.Timeout() {
		t.Errorf("the connection outlived the access: %v", err)
	}
	mu.Lock()
	before := doors
	mu.Unlock()
	if c, _, err := open(time.Second); err == nil {
		_ = c.Close()
		t.Error("a new connection came in without access")
	}
	mu.Lock()
	defer mu.Unlock()
	if doors != before {
		t.Error("the door was asked for somebody who may not come in")
	}
}

// Visitors from the internet come through a device that is an entrance. For them there are the pages with https, whatever
// else the policy would let that device open, and places of their own.
func TestAnEntranceReachesPagesAndNothingElse(t *testing.T) {
	policy := devicePolicy(deviceAddr, []acl.CompiledFilterRule{rule(meshAddr, acl.ProtocolTCP, 2342, acl.ActionAccept),
		rule(meshAddr, acl.ProtocolTCP, 9000, acl.ActionAccept)}, nil)
	tr := newTriangle(t, policy, true)
	at := netip.MustParseAddrPort(serviceAt + ":443")
	table := services(t, ServiceAddress{Proto: ProtoTCP, At: at, Node: netip.MustParseAddrPort(meshAddr + ":2342"), Page: "photos"})
	there := tr.n.peerEntry()
	there.AllowedIPs = append(there.AllowedIPs, prefix32(serviceAt))
	phone := tr.d.peerEntry()
	phone.PresharedKey, phone.Endpoint = testPSK, ""
	if err := tr.g.dev.SetPeers([]Peer{there, phone}); err != nil {
		t.Fatal(err)
	}
	tr.g.dev.SetServices(table(gwAddr))
	if err := tr.n.dev.SetDoorway(&Doorway{
		May: func(netip.Addr, ServiceAddress, bool) bool { return true },
		Bring: func(_ context.Context, v PageVisit) (net.Conn, error) {
			ours, theirs := net.Pipe()
			go func() {
				_, _ = fmt.Fprintf(theirs, "entrance %v\n", v.Entrance)
				_, _ = theirs.Read(make([]byte, 1))
				_ = theirs.Close()
			}()
			return ours, nil
		},
	}); err != nil {
		t.Fatal(err)
	}
	tr.n.dev.SetServices(table(meshAddr))
	callers(t, tr.n.dev, meshAddr+":2342") // the program of the page, which asks no door
	callers(t, tr.n.dev, meshAddr+":9000")

	open := func(at string) (net.Conn, string) {
		t.Helper()
		var err error
		for end := time.Now().Add(12 * time.Second); time.Now().Before(end); {
			ctx, stop := context.WithTimeout(context.Background(), 2*time.Second)
			var c net.Conn
			c, err = tr.d.dev.DialContext(ctx, "tcp", at)
			stop()
			if err == nil {
				t.Cleanup(func() { _ = c.Close() })
				_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
				line := make([]byte, 32)
				n, _ := c.Read(line)
				return c, string(line[:n])
			}
		}
		t.Fatal(err)
		return nil, ""
	}
	ended := func(c net.Conn) bool {
		_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
		_, err := c.Read(make([]byte, 1))
		var late net.Error
		return err != nil && (!errors.As(err, &late) || !late.Timeout())
	}
	as, said1 := open(at.String())
	if said1 != "entrance false\n" {
		t.Fatalf("a device: %q", said1)
	}
	plain := netip.AddrPortFrom(at.Addr(), plainPort).String()
	if _, got := open(plain); got != "entrance false\n" {
		t.Fatalf("control: the page does not answer a device without https: %q", got)
	}
	for _, port := range []string{"2342", "9000"} {
		if got, err := said(tr.d.dev, meshAddr+":"+port, 3*time.Second); err != nil {
			t.Fatalf("control: the program at %s does not answer a device: %q %v", port, got, err)
		}
	}

	tr.n.dev.SetEntrances([]netip.Addr{netip.MustParseAddr(deviceAddr)})
	if !ended(as) {
		t.Error("what it opened as a device went on when it became an entrance")
	}
	as, said1 = open(at.String())
	if said1 != "entrance true\n" {
		t.Errorf("an entrance: %q", said1)
	}
	for _, to := range []string{meshAddr + ":2342", meshAddr + ":9000", serviceAt + ":80", serviceAt + ":2342"} {
		if got, err := said(tr.d.dev, to, time.Second); err == nil {
			t.Errorf("an entrance reaches %s: %q", to, got)
		}
	}

	// Not even a refusal comes back, which would tell that somebody is there.
	ctx, stop := context.WithTimeout(context.Background(), time.Second)
	defer stop()
	if c, err := tr.d.dev.DialContext(ctx, "tcp", plain); err == nil {
		_ = c.Close()
		t.Error("an entrance reaches a page without https")
	} else if ctx.Err() == nil {
		t.Errorf("an entrance gets an answer without https: %v", err)
	}

	tr.n.dev.SetEntrances(nil)
	if !ended(as) {
		t.Error("what it opened as an entrance went on when it was none any more")
	}
}

// Who took an entrance over can begin connections and never answer. The devices of the network still get in.
func TestAnEntranceThatNeverAnswersKeepsNobodyOut(t *testing.T) {
	tr := newTriangle(t, devicePolicy(deviceAddr, []acl.CompiledFilterRule{rule(meshAddr, acl.ProtocolTCP, 2342, acl.ActionAccept)}, nil), true)
	at, bad := netip.MustParseAddrPort(serviceAt+":443"), netip.MustParseAddr("100.64.0.77")
	table := services(t, ServiceAddress{Proto: ProtoTCP, At: at, Node: netip.MustParseAddrPort(meshAddr + ":2342"), Page: "photos"})
	there := tr.n.peerEntry()
	there.AllowedIPs = append(there.AllowedIPs, prefix32(serviceAt))
	phone := tr.d.peerEntry()
	phone.PresharedKey, phone.Endpoint = testPSK, ""
	if err := tr.g.dev.SetPeers([]Peer{there, phone}); err != nil {
		t.Fatal(err)
	}
	tr.g.dev.SetServices(table(gwAddr))
	if err := tr.n.dev.SetDoorway(&Doorway{
		May: func(netip.Addr, ServiceAddress, bool) bool { return true },
		Bring: func(context.Context, PageVisit) (net.Conn, error) {
			ours, theirs := net.Pipe()
			t.Cleanup(func() { _ = theirs.Close() })
			return ours, nil
		},
	}); err != nil {
		t.Fatal(err)
	}
	tr.n.dev.SetServices(table(meshAddr))
	tr.n.dev.SetEntrances([]netip.Addr{bad})
	pages := tr.n.dev.filter.pages.Load()
	for port := range uint16(2 * egressMaxInFlight) {
		pages.inject(firstPacket(bad, at, 1024+port))
	}
	dropped := pages.s.Stats().TCP.ForwardMaxInFlightDrop
	for end := time.Now().Add(5 * time.Second); dropped.Value() == 0; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("the entrance has as many beginnings as it likes")
		}
	}
	for end := time.Now().Add(12 * time.Second); ; {
		ctx, stop := context.WithTimeout(context.Background(), 2*time.Second)
		c, err := tr.d.dev.DialContext(ctx, "tcp", at.String())
		stop()
		if err == nil {
			_ = c.Close()
			return
		}
		if time.Now().After(end) {
			t.Fatalf("a device of the network: %v", err)
		}
	}
}

// firstPacket is a SYN over IPv4.
func firstPacket(from netip.Addr, to netip.AddrPort, port uint16) []byte {
	raw := make([]byte, header.IPv4MinimumSize+header.TCPMinimumSize)
	src, dst := tcpip.AddrFromSlice(from.AsSlice()), tcpip.AddrFromSlice(to.Addr().AsSlice())
	ip := header.IPv4(raw)
	ip.Encode(&header.IPv4Fields{TotalLength: uint16(len(raw)), TTL: 64, Protocol: uint8(header.TCPProtocolNumber), SrcAddr: src, DstAddr: dst})
	ip.SetChecksum(^ip.CalculateChecksum())
	syn := header.TCP(raw[header.IPv4MinimumSize:])
	syn.Encode(&header.TCPFields{SrcPort: port, DstPort: to.Port(), SeqNum: 1, DataOffset: header.TCPMinimumSize, Flags: header.TCPFlagSyn, WindowSize: 65535})
	syn.SetChecksum(^syn.CalculateChecksum(header.PseudoHeaderChecksum(header.TCPProtocolNumber, src, dst, header.TCPMinimumSize)))
	return raw
}

func TestVisitorsOfAnEntranceHavePlacesOfTheirOwn(t *testing.T) {
	outside, phone := netip.MustParseAddr("100.64.0.9"), netip.MustParseAddr("100.64.0.3")
	at := netip.MustParseAddrPort(serviceAt + ":443")
	l := &pageFlows{way: &Doorway{May: func(netip.Addr, ServiceAddress, bool) bool { return true }}, open: map[*pageFlow]struct{}{},
		entrance: func(a netip.Addr) bool { return a == outside },
		table:    services(t, ServiceAddress{Proto: ProtoTCP, At: at, Node: netip.MustParseAddrPort(meshAddr + ":2342"), Page: "photos"})(meshAddr)}
	n := 0
	for ; n <= maxEntranceFlows; n++ {
		if c, _ := l.take(outside, at); c == nil {
			break
		}
	}
	if n != maxEntranceFlows {
		t.Errorf("%d from the entrance", n)
	}
	for n = 0; n <= maxPageFlowsFrom; n++ {
		if c, _ := l.take(phone, at); c == nil {
			break
		}
	}
	if n != maxPageFlowsFrom {
		t.Errorf("%d from a device while the entrance is full", n)
	}
	l = &pageFlows{way: l.way, open: map[*pageFlow]struct{}{}, entrance: l.entrance, table: l.table}
	plain := netip.AddrPortFrom(at.Addr(), 80)
	if c, _ := l.take(phone, plain); c == nil {
		t.Error("the page does not answer at the port that leads to https")
	}
	if c, _ := l.take(outside, plain); c != nil {
		t.Error("an entrance without https")
	}
}
