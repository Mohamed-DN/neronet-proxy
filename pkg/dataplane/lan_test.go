package dataplane

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strings"
	"testing"
	"time"
)

func lanTCP(src, dst string, port uint16) Packet {
	return Packet{Version: 4, Protocol: ProtoTCP, Src: netip.MustParseAddr(src), Dst: netip.MustParseAddr(dst), SrcPort: 40000, DstPort: port}
}

func TestAnAddressAtHomeKeepsItsPlaceInTheMeshsRange(t *testing.T) {
	for _, c := range []struct{ mapped, real, asked, want string }{
		{"100.113.1.0/24", "192.168.1.0/24", "100.113.1.50", "192.168.1.50"},
		{"100.112.0.0/16", "10.7.0.0/16", "100.112.3.9", "10.7.3.9"},
		{"100.112.4.0/22", "172.16.8.0/22", "100.112.7.255", "172.16.11.255"},
		{"100.112.0.200/30", "192.168.0.4/30", "100.112.0.202", "192.168.0.6"},
		{"100.112.0.9/32", "192.168.5.1/32", "100.112.0.9", "192.168.5.1"},
	} {
		h := LANHome{Mapped: netip.MustParsePrefix(c.mapped), Real: netip.MustParsePrefix(c.real)}
		if got := h.real(netip.MustParseAddr(c.asked)); got != netip.MustParseAddr(c.want) {
			t.Errorf("%s in %s: got %s, want %s", c.asked, c.mapped, got, c.want)
		}
	}
}

func TestAHomeNetworkIsOnlyForItsList(t *testing.T) {
	h := LANHome{
		Mapped: netip.MustParsePrefix("100.112.1.0/24"), Real: netip.MustParsePrefix("192.168.1.0/24"),
		Clients: map[netip.Addr][]InternetRule{
			netip.MustParseAddr(deviceAddr): {{Prefix: netip.MustParsePrefix("100.112.1.1/32"), PortHi: 65535}},
		},
	}
	if err := h.decide(lanTCP(deviceAddr, "100.112.1.50", 443)); err != nil {
		t.Errorf("a device on the list was refused: %v", err)
	}
	if err := h.decide(lanTCP(deviceAddr, "100.112.1.1", 80)); !errors.Is(err, errEgressRule) {
		t.Errorf("the router, which a rule closes: got %v", err)
	}
	if err := h.decide(lanTCP(meshAddr, "100.112.1.50", 443)); !errors.Is(err, errLAN) {
		t.Errorf("a device that is not on the list: got %v", err)
	}
	ping := lanTCP(deviceAddr, "100.112.1.50", 0)
	ping.Protocol = ProtoICMPv4
	if err := h.decide(ping); !errors.Is(err, errEgressProto) {
		t.Errorf("ICMP: got %v", err)
	}
	later := lanTCP(deviceAddr, "100.112.1.50", 0)
	later.Fragment = true
	if err := h.decide(later); !errors.Is(err, errEgressFragment) {
		t.Errorf("a fragment: got %v", err)
	}
}

func TestNothingAtHomeOpensAConnection(t *testing.T) {
	a := LANAccess{Mapped: netip.MustParsePrefix("100.112.1.0/24")}
	table := &LANTable{Own: []LANAccess{a}, flows: newEgressConntrack()}
	f := newFilteredTUN(newNullTUN(), nil)
	f.lan.Store(table)
	out := lanTCP(meshAddr, "100.112.1.50", 443)
	if taken, err := f.lanOwn(reversed(out), false); !taken || err == nil {
		t.Fatalf("a packet nobody asked for was let in: taken %v, %v", taken, err)
	}
	if taken, err := f.lanOwn(out, true); !taken || err != nil {
		t.Fatalf("a packet to the network: taken %v, %v", taken, err)
	}
	if taken, err := f.lanOwn(reversed(out), false); !taken || err != nil {
		t.Fatalf("the answer: taken %v, %v", taken, err)
	}
	// A rule that comes later ends what is open.
	table.Own[0].Rules = []InternetRule{{Prefix: a.Mapped, PortHi: 65535}}
	if _, err := f.lanOwn(reversed(out), false); err == nil {
		t.Fatal("the answer of a flow a rule closed was let in")
	}
	if taken, _ := f.lanOwn(lanTCP(meshAddr, "100.64.0.9", 443), true); taken {
		t.Fatal("a packet to a device was taken for one to a home network")
	}
}

// home stands in for one home: it answers on TCP and UDP with its name, whatever address at home is asked for, and
// notes which one that was.
type home struct {
	name  string
	node  *testNode
	asked chan string
}

func newHome(t *testing.T, name string, node *testNode) *home {
	t.Helper()
	h := &home{name: name, node: node, asked: make(chan string, 64)}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close(); _ = pc.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer func() { _ = c.Close() }()
				lines := bufio.NewScanner(c)
				for lines.Scan() {
					_, _ = fmt.Fprintf(c, "%s heard %s\n", h.name, lines.Text())
				}
			}()
		}
	}()
	go func() {
		buf := make([]byte, 512)
		for {
			n, from, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			_, _ = pc.WriteTo([]byte(fmt.Sprintf("%s heard %s\n", h.name, strings.TrimSpace(string(buf[:n])))), from)
		}
	}()
	setDial(node, func(ctx context.Context, network, address string) (net.Conn, error) {
		h.asked <- address
		to := ln.Addr().String()
		if network == "udp" {
			to = pc.LocalAddr().String()
		}
		return (&net.Dialer{}).DialContext(ctx, network, to)
	})
	return h
}

// setDial says where the things of a home are. The carrier reads it after it has taken the same lock: what a packet carries
// from one to the other over a socket, the race detector does not see.
func setDial(node *testNode, dial func(ctx context.Context, network, address string) (net.Conn, error)) {
	flows := node.dev.filter.lanDial.Load().lan
	flows.mu.Lock()
	defer flows.mu.Unlock()
	flows.dial = dial
}

// askHome sends a line until an answer comes, and returns it with the connection still open.
func askHome(d *Device, network, address string, within time.Duration) (string, net.Conn, error) {
	return askHomeOver(d.DialContext, network, address, within)
}

type dialFunc func(ctx context.Context, network, address string) (net.Conn, error)

func askHomeOver(dial dialFunc, network, address string, within time.Duration) (string, net.Conn, error) {
	err := errors.New("no time")
	for end := time.Now().Add(within); time.Now().Before(end); {
		var c net.Conn
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		c, err = dial(ctx, network, address)
		cancel()
		if err != nil {
			continue
		}
		_ = c.SetDeadline(time.Now().Add(2 * time.Second))
		_, _ = fmt.Fprintln(c, "hello")
		var line string
		if line, err = bufio.NewReader(c).ReadString('\n'); err == nil {
			_ = c.SetDeadline(time.Time{})
			return strings.TrimSpace(line), c, nil
		}
		_ = c.Close()
	}
	return "", nil, err
}

// piece is a part of a UDP packet, as a sender cuts what is larger than its MTU.
func piece(src, dst string, id uint16, offset uint16, more bool) []byte {
	b := make([]byte, 28)
	b[0], b[3], b[8], b[9] = 0x45, 28, 64, ProtoUDP
	binary.BigEndian.PutUint16(b[4:], id)
	binary.BigEndian.PutUint16(b[6:], offset/8)
	if more {
		b[6] |= 0x20
	}
	copy(b[12:], netip.MustParseAddr(src).AsSlice())
	copy(b[16:], netip.MustParseAddr(dst).AsSlice())
	if offset == 0 {
		binary.BigEndian.PutUint16(b[20:], 40000)
		binary.BigEndian.PutUint16(b[22:], 554)
	}
	return b
}

func TestTheRestOfALargePacketFollowsItsFirstPart(t *testing.T) {
	a := LANAccess{Mapped: netip.MustParsePrefix("100.112.1.0/24"), Rules: []InternetRule{{Prefix: netip.MustParsePrefix("100.112.1.9/32"), PortHi: 65535}}}
	f := newFilteredTUN(newNullTUN(), nil)
	f.lan.Store(&LANTable{Own: []LANAccess{a}, flows: newEgressConntrack(), pieces: newLANPieces()})
	passes := func(raw []byte, outbound bool) bool {
		p, ok := ParsePacket(raw)
		if !ok {
			t.Fatal("not a packet")
		}
		taken, err := f.lanOwn(p, outbound)
		if !taken {
			t.Fatal("not a packet of a home network")
		}
		return err == nil
	}
	for _, c := range []struct {
		why      string
		raw      []byte
		outbound bool
		want     bool
	}{
		{"a later part alone", piece(meshAddr, "100.112.1.50", 1, 1400, true), true, false},
		{"the first part", piece(meshAddr, "100.112.1.50", 1, 0, true), true, true},
		{"the second", piece(meshAddr, "100.112.1.50", 1, 1400, true), true, true},
		{"the last", piece(meshAddr, "100.112.1.50", 1, 2800, false), true, true},
		{"a part of another packet", piece(meshAddr, "100.112.1.50", 2, 1400, false), true, false},
		{"the same number to another thing", piece(meshAddr, "100.112.1.51", 1, 1400, false), true, false},
		{"the first part to a closed thing", piece(meshAddr, "100.112.1.9", 3, 0, true), true, false},
		{"and the rest of it", piece(meshAddr, "100.112.1.9", 3, 1400, false), true, false},
		{"a later part from home alone", piece("100.112.1.50", meshAddr, 1, 1400, false), false, false},
	} {
		if got := passes(c.raw, c.outbound); got != c.want {
			t.Errorf("%s: passes %v, want %v", c.why, got, c.want)
		}
	}
	answer := piece("100.112.1.50", meshAddr, 7, 0, true)
	binary.BigEndian.PutUint16(answer[20:], 554)
	binary.BigEndian.PutUint16(answer[22:], 40000)
	if !passes(answer, false) || !passes(piece("100.112.1.50", meshAddr, 7, 1400, false), false) {
		t.Error("a large answer was refused")
	}
}

// A picture of a camera comes in packets larger than the tunnel takes at once, and a stream in one direction only.
func TestALargePacketReachesTheThingAndItsAnswerComesBack(t *testing.T) {
	carrier, user := newTestNode(t, gwAddr+"/10", nil), newTestNode(t, deviceAddr+"/10", nil)
	mapped := netip.MustParsePrefix("100.112.1.0/24")
	there := carrier.peerEntry()
	there.AllowedIPs = append(there.AllowedIPs, mapped)
	if err := user.dev.SetPeers([]Peer{there}); err != nil {
		t.Fatal(err)
	}
	if err := carrier.dev.SetPeers([]Peer{user.peerEntry()}); err != nil {
		t.Fatal(err)
	}
	if err := user.dev.SetLAN(&LANTable{Own: []LANAccess{{Mapped: mapped}}}); err != nil {
		t.Fatal(err)
	}
	if err := carrier.dev.SetLAN(&LANTable{Homes: []LANHome{{
		Mapped: mapped, Real: netip.MustParsePrefix("192.168.1.0/24"),
		Clients: map[netip.Addr][]InternetRule{netip.MustParseAddr(deviceAddr): nil},
	}}}); err != nil {
		t.Fatal(err)
	}
	echo, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = echo.Close() }()
	go func() {
		buf := make([]byte, 65535)
		for {
			n, from, err := echo.ReadFrom(buf)
			if err != nil {
				return
			}
			_, _ = echo.WriteTo(buf[:n], from)
		}
	}()
	setDial(carrier, func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, echo.LocalAddr().String())
	})

	c, err := user.dev.DialContext(context.Background(), "udp", "100.112.1.50:554")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	// A Mac sends no datagram over 9,216 bytes.
	for _, size := range []int{100, 1392, 1393, 4000, 9000} {
		sent, got := bytes.Repeat([]byte{byte(size)}, size), make([]byte, 65535)
		n := 0
		for try := 0; try < 10 && n == 0; try++ {
			_, _ = c.Write(sent)
			_ = c.SetReadDeadline(time.Now().Add(time.Second))
			n, _ = c.Read(got)
		}
		if !bytes.Equal(got[:n], sent) {
			t.Errorf("%d bytes: %d came back", size, n)
		}
	}
}

// A stream goes one way: the end that only listens must not end it.
func TestAStreamInOneDirectionStaysOpen(t *testing.T) {
	c := &lanFlow{}
	c.touch()
	client, _ := net.Pipe()
	thing, camera := net.Pipe()
	done := make(chan struct{})
	go func() { c.pipeUDP(discarding{client}, thing, 200*time.Millisecond); close(done) }()
	for range 10 {
		if _, err := camera.Write([]byte("picture")); err != nil {
			t.Fatalf("the stream ended: %v", err)
		}
		time.Sleep(50 * time.Millisecond)
	}
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Error("a quiet pair of ports stays open")
	}
}

type discarding struct{ net.Conn }

func (discarding) Write(b []byte) (int, error) { return len(b), nil }

// Five homes, all of them 192.168.1.0/24, and a phone whose only peer is the gateway, which is one of the homes itself.
func TestAPhoneReachesFiveHomesWithTheSameAddresses(t *testing.T) {
	const homes = 5
	g := newTestNode(t, gwAddr+"/10", nil)
	d := newTestNode(t, deviceAddr+"/10", nil)
	through := g.peerEntry()
	through.AllowedIPs = []netip.Prefix{netip.MustParsePrefix("100.64.0.0/10")}
	through.PresharedKey = testPSK
	if err := d.dev.SetPeers([]Peer{through}); err != nil {
		t.Fatal(err)
	}
	phone := netip.MustParseAddr(deviceAddr)
	real := netip.MustParsePrefix("192.168.1.0/24")
	mapped := func(i int) netip.Prefix { return netip.MustParsePrefix(fmt.Sprintf("100.%d.1.0/24", 112+i)) }
	carrier := func(i int, clients map[netip.Addr][]InternetRule) *LANTable {
		return &LANTable{
			Homes:   []LANHome{{Mapped: mapped(i), Real: real, Clients: clients}},
			Refused: func(a netip.Addr) bool { return a == netip.MustParseAddr("192.168.1.10") },
		}
	}
	onList := map[netip.Addr][]InternetRule{phone: {{Prefix: netip.PrefixFrom(mapped(1).Addr().Next(), 32), PortHi: 65535}}}

	atGateway := []Peer{deviceAtGateway(d)}
	gateway := carrier(0, onList)
	gateway.Devices = map[netip.Addr][]LANAccess{}
	nodes := []*testNode{g}
	for i := 1; i < homes; i++ {
		n := newTestNode(t, fmt.Sprintf("100.64.0.%d/10", 20+i), nil)
		nodes = append(nodes, n)
		back := g.peerEntry()
		back.AllowedIPs = append(back.AllowedIPs, prefix32(deviceAddr))
		if err := n.dev.SetPeers([]Peer{back}); err != nil {
			t.Fatal(err)
		}
		if err := n.dev.SetLAN(carrier(i, onList)); err != nil {
			t.Fatal(err)
		}
		p := n.peerEntry()
		p.AllowedIPs = append(p.AllowedIPs, mapped(i))
		atGateway = append(atGateway, p)
		gateway.Devices[phone] = append(gateway.Devices[phone], LANAccess{Mapped: mapped(i)})
	}
	if err := g.dev.SetPeers(atGateway); err != nil {
		t.Fatal(err)
	}
	if err := g.dev.SetLAN(gateway); err != nil {
		t.Fatal(err)
	}

	open := map[int]net.Conn{}
	places := map[int]*home{}
	for i, n := range nodes {
		h := newHome(t, fmt.Sprintf("home-%d", i), n)
		places[i] = h
		for _, network := range []string{"tcp", "udp"} {
			address := netip.AddrPortFrom(netip.AddrFrom4([4]byte{100, byte(112 + i), 1, 50}), 8080).String()
			line, c, err := askHome(d.dev, network, address, 15*time.Second)
			if err != nil {
				t.Fatalf("%s to home %d: %v", network, i, err)
			}
			if want := h.name + " heard hello"; line != want {
				t.Fatalf("%s to home %d: got %q, want %q", network, i, line, want)
			}
			if at := <-h.asked; at != "192.168.1.50:8080" {
				t.Fatalf("home %d was asked for %s", i, at)
			}
			if network == "tcp" {
				open[i] = c
			} else {
				_ = c.Close()
			}
			for len(h.asked) > 0 {
				<-h.asked
			}
		}
	}

	// What a rule closes at one home, and the carrier's own address at every home.
	for i, address := range map[int]string{1: "100.113.1.1:80", 2: "100.114.1.10:80", 0: "100.112.1.10:80"} {
		if _, _, err := askHome(d.dev, "tcp", address, 2*time.Second); err == nil {
			t.Errorf("%s was reached", address)
		}
		if n := len(places[i].asked); n != 0 {
			t.Errorf("home %d was asked %d time(s) for %s", i, n, address)
		}
	}

	// Taken off the list: the open connection ends at once, and no new one opens. The other homes notice nothing.
	for _, i := range []int{0, 3} {
		next := carrier(i, map[netip.Addr][]InternetRule{})
		if i == 0 {
			next.Devices = gateway.Devices
		}
		if err := nodes[i].dev.SetLAN(next); err != nil {
			t.Fatal(err)
		}
		_ = open[i].SetReadDeadline(time.Now().Add(5 * time.Second))
		if _, err := open[i].Read(make([]byte, 1)); err == nil || errors.Is(err, context.DeadlineExceeded) || isTimeout(err) {
			t.Errorf("the open connection to home %d did not end: %v", i, err)
		}
		if _, _, err := askHome(d.dev, "tcp", fmt.Sprintf("100.%d.1.50:8080", 112+i), 2*time.Second); err == nil {
			t.Errorf("home %d still opens connections", i)
		}
	}
	for _, i := range []int{1, 2, 4} {
		_ = open[i].SetDeadline(time.Now().Add(5 * time.Second))
		_, _ = fmt.Fprintln(open[i], "again")
		line, err := bufio.NewReader(open[i]).ReadString('\n')
		if err != nil || strings.TrimSpace(line) != places[i].name+" heard again" {
			t.Errorf("home %d after the others closed: %q, %v", i, line, err)
		}
	}
}
