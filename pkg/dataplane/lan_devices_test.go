package dataplane

import (
	"bytes"
	"context"
	"net"
	"net/netip"
	"testing"
	"time"
)

// A VLESS device is a stack inside the gateway, so its packets reach the home networks' check by another road than a
// WireGuard device's. AmneziaWG has the same test in awg_exit_test.go.
func TestVirtualDeviceReachesAHomeOnlyIfItMay(t *testing.T) {
	g := newTestNode(t, gwAddr+"/10", nil)
	device := netip.MustParseAddr(deviceAddr)
	if err := g.dev.SetVirtualDevices([]VirtualSpec{{ID: "dev-1", Addrs: []netip.Addr{device}}}); err != nil {
		t.Fatal(err)
	}
	vd, _ := g.dev.VirtualDialer("dev-1")
	checkHomes(t, g, nil, deviceAddr, vd.DialContext)
}

// checkHomes asks for a thing in two homes, the gateway's own and one behind another node, as the device with this
// address: before it may, while it may, and after it no longer may. devices are the gateway's peers for it, if any.
func checkHomes(t *testing.T, g *testNode, devices []Peer, address string, dial dialFunc) {
	t.Helper()
	device := netip.MustParseAddr(address)
	real := netip.MustParsePrefix("192.168.1.0/24")
	here, there := netip.MustParsePrefix("100.112.1.0/24"), netip.MustParsePrefix("100.113.1.0/24")
	n := newTestNode(t, meshAddr+"/10", nil)
	carrier := n.peerEntry()
	carrier.AllowedIPs = append(carrier.AllowedIPs, there)
	if err := g.dev.SetPeers(append(devices, carrier)); err != nil {
		t.Fatal(err)
	}
	gateway := g.peerEntry()
	gateway.AllowedIPs = append(gateway.AllowedIPs, prefix32(address))
	if err := n.dev.SetPeers([]Peer{gateway}); err != nil {
		t.Fatal(err)
	}
	// The far home would take the device all along: what stops it there is the gateway alone.
	yes := map[netip.Addr][]InternetRule{device: nil}
	if err := n.dev.SetLAN(&LANTable{Homes: []LANHome{{Mapped: there, Real: real, Clients: yes}}}); err != nil {
		t.Fatal(err)
	}
	install := func(may bool) {
		t.Helper()
		table := &LANTable{Homes: []LANHome{{Mapped: here, Real: real}}}
		if may {
			table.Homes[0].Clients = yes
			table.Devices = map[netip.Addr][]LANAccess{device: {{Mapped: there}}}
		}
		if err := g.dev.SetLAN(table); err != nil {
			t.Fatal(err)
		}
	}
	install(false)
	homes := map[string]*home{"100.112.1.50:8080": newHome(t, "here", g), "100.113.1.50:8080": newHome(t, "there", n)}
	refused := func(when string) {
		t.Helper()
		for at, h := range homes {
			for len(h.asked) > 0 {
				<-h.asked
			}
			for _, network := range []string{"tcp", "udp"} {
				if _, _, err := askHomeOver(dial, network, at, 2*time.Second); err == nil || len(h.asked) != 0 {
					t.Errorf("%s: %s reached the home %q", when, network, h.name)
				}
			}
		}
	}
	refused("before the device may")

	install(true)
	var open []net.Conn
	for at, h := range homes {
		for _, network := range []string{"tcp", "udp"} {
			line, c, err := askHomeOver(dial, network, at, 15*time.Second)
			if err != nil || line != h.name+" heard hello" {
				t.Fatalf("%s to the home %q: %q, %v", network, h.name, line, err)
			}
			if network == "tcp" {
				open = append(open, c)
			} else {
				_ = c.Close()
			}
		}
	}
	largePackets(t, dial, homes)

	install(false)
	for _, c := range open {
		_, _ = c.Write([]byte("again\n"))
		_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
		if k, err := c.Read(make([]byte, 64)); err == nil {
			t.Errorf("an open connection still passed %d bytes after the device was taken off", k)
		}
	}
	refused("after the device was taken off")
}

// largePackets sends datagrams that do not fit the tunnel at once, so their later parts carry no ports.
func largePackets(t *testing.T, dial dialFunc, homes map[string]*home) {
	t.Helper()
	echo, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = echo.Close() })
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
	for at, h := range homes {
		flows, before := h.node.dev.filter.lanDial.Load().lan, h.node.dev.filter.lanDial.Load().lan.dial
		flows.dial = func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, echo.LocalAddr().String())
		}
		c, err := dial(context.Background(), "udp", at)
		if err != nil {
			t.Fatal(err)
		}
		sent, got, n := bytes.Repeat([]byte("large"), 800), make([]byte, 65535), 0
		for try := 0; try < 10 && n == 0; try++ {
			_, _ = c.Write(sent)
			_ = c.SetReadDeadline(time.Now().Add(time.Second))
			n, _ = c.Read(got)
		}
		_ = c.Close()
		if !bytes.Equal(got[:n], sent) {
			t.Errorf("a packet of %d bytes to the home %q: %d came back", len(sent), h.name, n)
		}
		flows.dial = before
	}
}
