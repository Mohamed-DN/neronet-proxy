//go:build awg

package dataplane

import (
	"context"
	"encoding/hex"
	"fmt"
	"net/netip"
	"os"
	"sync"
	"testing"
	"time"

	awgconn "github.com/amnezia-vpn/amneziawg-go/v3/conn"
	awgdevice "github.com/amnezia-vpn/amneziawg-go/v3/device"
	awgtun "github.com/amnezia-vpn/amneziawg-go/v3/tun"
	netstack "github.com/sovereign/proxy/v4/third_party/wireguard-netstack"
	"golang.zx2c4.com/wireguard/tun"

	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/crypto"
	"github.com/sovereign/proxy/v4/pkg/dns"
)

// A device on AmneziaWG is a device like any other: what an exit, mesh names or a rule does
// for one on plain WireGuard it has to do for it too (ADR 0063). The client here has an IP
// stack of its own, so these are real TCP connections and real datagrams.

// awgStackTUN gives amneziawg-go the userspace stack of wireguard-go, whose tun.Device is a
// distinct type with the same methods.
type awgStackTUN struct {
	dev    tun.Device
	events chan awgtun.Event
	once   sync.Once
}

func (a *awgStackTUN) File() *os.File { return nil }
func (a *awgStackTUN) Read(b [][]byte, s []int, o int) (int, error) {
	return a.dev.Read(b, s, o)
}
func (a *awgStackTUN) Write(b [][]byte, o int) (int, error) { return a.dev.Write(b, o) }
func (a *awgStackTUN) MTU() (int, error)                    { return a.dev.MTU() }
func (a *awgStackTUN) Name() (string, error)                { return "awgclient", nil }
func (a *awgStackTUN) Events() <-chan awgtun.Event          { return a.events }
func (a *awgStackTUN) BatchSize() int                       { return a.dev.BatchSize() }
func (a *awgStackTUN) Close() error {
	a.once.Do(func() { close(a.events) })
	return a.dev.Close()
}

// newAWGStackClient is a full-tunnel AmneziaWG device: every destination goes to the gateway.
func newAWGStackClient(t *testing.T, g *testNode, p AWGParams) (*netstack.Net, Peer) {
	t.Helper()
	if err := g.dev.StartAWG(AWGConfig{Params: p}); err != nil {
		t.Fatalf("starting the gateway's AmneziaWG device: %v", err)
	}
	port, err := g.dev.AWGPort()
	if err != nil {
		t.Fatal(err)
	}
	keys, err := crypto.GenerateKeypair()
	if err != nil {
		t.Fatal(err)
	}
	stack, tnet, err := netstack.CreateNetTUN([]netip.Addr{netip.MustParseAddr(awgClientAddr)}, []netip.Addr{ExitDNS}, 1280)
	if err != nil {
		t.Fatal(err)
	}
	dev := awgdevice.NewDevice(&awgStackTUN{dev: stack, events: make(chan awgtun.Event)}, awgconn.NewDefaultBind(), awgTestLogger())
	t.Cleanup(dev.Close)
	if err := dev.IpcSet(fmt.Sprintf("private_key=%s\n", hex.EncodeToString(keys.PrivateKey[:])) + p.uapi() +
		fmt.Sprintf("public_key=%s\npreshared_key=%s\nendpoint=127.0.0.1:%d\nreplace_allowed_ips=true\nallowed_ip=0.0.0.0/0\n",
			hex.EncodeToString(g.keys.PublicKey[:]), testPSK, port)); err != nil {
		t.Fatal(err)
	}
	if err := dev.Up(); err != nil {
		t.Fatal(err)
	}
	return tnet, Peer{
		PublicKey:    hex.EncodeToString(keys.PublicKey[:]),
		AllowedIPs:   []netip.Prefix{prefix32(awgClientAddr)},
		PresharedKey: testPSK,
		Profile:      true,
		AWG:          true,
	}
}

func TestAWGDeviceLeavesThroughTheGatewayExit(t *testing.T) {
	lan := lanAddr(t)
	echo := newHostEcho(t, lan)
	g := newTestNode(t, gwAddr+"/10", nil)
	tnet, peer := newAWGStackClient(t, g, testAWGParams())
	if err := g.dev.SetPeers([]Peer{peer}); err != nil {
		t.Fatal(err)
	}

	// The device's internet rules decide, as for a WireGuard device.
	if err := g.dev.SetEgress(egressFor(awgClientAddr, &EgressClient{ID: "dev", Via: EgressLocal, AllowLAN: true, Rules: refuseAll()}), netip.AddrPort{}); err != nil {
		t.Fatal(err)
	}
	if err := echoOver(tnet.DialContext, echo.addr, 4*time.Second); err == nil {
		t.Fatal("the device reached a destination its internet rules drop")
	}
	if g.dev.Stats().EgressDropped == 0 {
		t.Fatal("the exit never saw the device's packets: they were lost before the exit's checks")
	}
	if err := g.dev.SetEgress(egressFor(awgClientAddr, &EgressClient{ID: "dev", Via: EgressLocal, AllowLAN: true}), netip.AddrPort{}); err != nil {
		t.Fatal(err)
	}
	if err := echoOver(tnet.DialContext, echo.addr, 10*time.Second); err != nil {
		t.Fatalf("AmneziaWG device -> internet through the gateway exit: %v", err)
	}
	for _, src := range echo.sources() {
		if overlayPrefixes[0].Contains(src) {
			t.Fatalf("the internet saw the device's overlay address %s", src)
		}
	}
}

func TestAWGDeviceLeavesThroughAMeshExit(t *testing.T) {
	lan := lanAddr(t)
	echo := newHostEcho(t, lan)
	g := newTestNode(t, gwAddr+"/10", nil)
	x := newTestNode(t, meshAddr+"/10", nil)
	tnet, peer := newAWGStackClient(t, g, testAWGParams())
	exitAtGw := x.peerEntry()
	exitAtGw.AllowedIPs = append(exitAtGw.AllowedIPs, netip.MustParsePrefix("0.0.0.0/0"), netip.MustParsePrefix("::/0"))
	if err := g.dev.SetPeers([]Peer{exitAtGw, peer}); err != nil {
		t.Fatal(err)
	}
	gwAtExit := g.peerEntry()
	gwAtExit.AllowedIPs = []netip.Prefix{prefix32(gwAddr), prefix32(awgClientAddr)}
	if err := x.dev.SetPeers([]Peer{gwAtExit}); err != nil {
		t.Fatal(err)
	}
	if err := g.dev.SetEgress(egressFor(awgClientAddr, &EgressClient{ID: "dev", Via: EgressMesh, AllowLAN: true}), netip.AddrPort{}); err != nil {
		t.Fatal(err)
	}
	if err := x.dev.SetEgress(egressFor(awgClientAddr, &EgressClient{ID: "dev", Via: EgressLocal, AllowLAN: true}), netip.AddrPort{}); err != nil {
		t.Fatal(err)
	}
	if err := echoOver(tnet.DialContext, echo.addr, 12*time.Second); err != nil {
		t.Fatalf("AmneziaWG device -> gateway -> mesh exit -> internet: %v", err)
	}
	// An exit that is gone means no internet, never another way out.
	if err := g.dev.SetEgress(egressFor(awgClientAddr, &EgressClient{ID: "dev", Via: EgressNone}), netip.AddrPort{}); err != nil {
		t.Fatal(err)
	}
	before := len(echo.sources())
	if err := echoOver(tnet.DialContext, echo.addr, 4*time.Second); err == nil || len(echo.sources()) != before {
		t.Fatal("the device reached the internet with its exit gone")
	}
}

func TestAWGDeviceGetsMeshNames(t *testing.T) {
	g := newTestNode(t, gwAddr+"/10", nil)
	tnet, peer := newAWGStackClient(t, g, testAWGParams())
	if err := g.dev.SetPeers([]Peer{peer}); err != nil {
		t.Fatal(err)
	}
	filter := acl.NewNetstackFilter()
	filter.UpdatePolicy(allowAllPolicy())
	table := NewForwardTable()
	table.AddDevice(netip.MustParseAddr(awgClientAddr), filter)
	g.dev.SetForwarding(table)
	if err := g.dev.SetMeshDNS(&MeshDNS{
		Answer: func(q []byte, _ dns.Visible) ([]byte, bool) { return append([]byte("re:"), q...), false },
	}); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		c, err := tnet.DialContext(context.Background(), "udp", netip.AddrPortFrom(ExitDNS, 53).String())
		if err != nil {
			t.Fatal(err)
		}
		_ = c.SetDeadline(time.Now().Add(time.Second))
		_, _ = c.Write([]byte("name"))
		buf := make([]byte, 16)
		n, _ := c.Read(buf)
		c.Close()
		if string(buf[:n]) == "re:name" {
			return
		}
	}
	t.Fatal("a device on AmneziaWG got no answer from the mesh resolver")
}

// The engine only checks that a packet's source belongs to the peer that sent it. A device that
// uses another device's address must not get that device's exit.
func TestAWGDeviceCannotUseAnotherDevicesAddress(t *testing.T) {
	echo := newHostEcho(t, lanAddr(t))
	g := newTestNode(t, gwAddr+"/10", nil)
	tnet, peer := newAWGStackClient(t, g, testAWG3Params())
	victim := egressFor(awgClientAddr, &EgressClient{ID: "victim", Via: EgressLocal, AllowLAN: true})
	if err := g.dev.SetEgress(victim, netip.AddrPort{}); err != nil {
		t.Fatal(err)
	}
	peer.AllowedIPs = []netip.Prefix{prefix32("100.64.0.77")}
	if err := g.dev.SetPeers([]Peer{peer}); err != nil {
		t.Fatal(err)
	}
	if err := echoOver(tnet.DialContext, echo.addr, 5*time.Second); err == nil {
		t.Fatal("a device left through another device's exit by using its address")
	}
	// The same device with the address it was given passes: the refusal was about the address.
	peer.AllowedIPs = []netip.Prefix{prefix32(awgClientAddr)}
	if err := g.dev.SetPeers([]Peer{peer}); err != nil {
		t.Fatal(err)
	}
	if err := echoOver(tnet.DialContext, echo.addr, 10*time.Second); err != nil {
		t.Fatalf("the device with its own address: %v", err)
	}
}

// Nothing crosses into the mesh for a device the forwarding table does not name.
func TestAWGDeviceUnknownToTheForwardingTableDoesNotCross(t *testing.T) {
	g := newTestNode(t, gwAddr+"/10", nil)
	n := newTestNode(t, meshAddr+"/10", nil)
	sourceRecorder(t, n.dev, 9999)
	tnet, device := newAWGStackClient(t, g, testAWG3Params())
	if err := g.dev.SetPeers([]Peer{n.peerEntry(), device}); err != nil {
		t.Fatal(err)
	}
	gw := g.peerEntry()
	gw.AllowedIPs = append(gw.AllowedIPs, prefix32(awgClientAddr))
	if err := n.dev.SetPeers([]Peer{gw}); err != nil {
		t.Fatal(err)
	}
	crosses := func() bool {
		ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
		defer cancel()
		c, err := tnet.DialContext(ctx, "tcp", meshAddr+":9999")
		if err == nil {
			c.Close()
		}
		return err == nil
	}
	filter := acl.NewNetstackFilter()
	filter.UpdatePolicy(allowAllPolicy())
	tableFor := func(addr string) *ForwardTable {
		table := NewForwardTable()
		table.AddDevice(netip.MustParseAddr(addr), filter)
		return table
	}
	if crosses() {
		t.Fatal("a packet crossed with no forwarding table")
	}
	g.dev.SetForwarding(tableFor("100.64.0.77"))
	if crosses() {
		t.Fatal("a packet crossed for a device the table does not name")
	}
	g.dev.SetForwarding(tableFor(awgClientAddr))
	if !crosses() {
		t.Fatal("the device did not cross once the table named it")
	}
}

// A home network answers a device on AmneziaWG as it answers one on WireGuard.
func TestAWGDeviceReachesAHomeOnlyIfItMay(t *testing.T) {
	g := newTestNode(t, gwAddr+"/10", nil)
	tnet, peer := newAWGStackClient(t, g, testAWG3Params())
	checkHomes(t, g, []Peer{peer}, awgClientAddr, tnet.DialContext)
}
