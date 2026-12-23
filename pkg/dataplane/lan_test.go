package dataplane

import (
	"bufio"
	"context"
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
	piece := lanTCP(deviceAddr, "100.112.1.50", 0)
	piece.Fragment = true
	if err := h.decide(piece); !errors.Is(err, errEgressFragment) {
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
	node.dev.filter.lanDial.Load().lan.dial = func(ctx context.Context, network, address string) (net.Conn, error) {
		h.asked <- address
		to := ln.Addr().String()
		if network == "udp" {
			to = pc.LocalAddr().String()
		}
		return (&net.Dialer{}).DialContext(ctx, network, to)
	}
	return h
}

// askHome sends a line until an answer comes, and returns it with the connection still open.
func askHome(d *Device, network, address string, within time.Duration) (string, net.Conn, error) {
	err := errors.New("no time")
	for end := time.Now().Add(within); time.Now().Before(end); {
		var c net.Conn
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		c, err = d.DialContext(ctx, network, address)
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
