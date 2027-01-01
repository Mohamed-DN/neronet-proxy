package meshnode

import (
	"context"
	"io"
	"net"
	"net/netip"
	"testing"
	"testing/synctest"
	"time"

	"golang.org/x/net/dns/dnsmessage"

	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
)

// passGateway is a gateway, with no way to ask the control plane, and what its data plane was last told.
type passGateway struct {
	*netmapManager
	names  *meshDNSRecorder
	table  *forwardingRecorder
	peers  []dataplane.Peer
	placed int
}

func newPassGateway(t *testing.T) *passGateway {
	t.Helper()
	g := &passGateway{names: &meshDNSRecorder{}}
	g.netmapManager, g.table = gatewayManager(t)
	g.setPeers = func(p []dataplane.Peer) error { g.peers, g.placed = p, g.placed+1; return nil }
	g.setMeshDNS = g.names.set
	g.SetMeshDNS(true, testUpstream)
	g.asleep = func() time.Duration { return 0 }
	return g
}

// passDoc has a server, a phone and a pass that ends, and lets the pass use a port of the gateway itself.
func passDoc(version uint64, ends time.Time) *control.NetmapResponse {
	doc := namedDoc()
	pass := doc.Peers[1]
	pass.NodeID, pass.PublicKeyHex, pass.AllowedIPs = "pass", "33"+profileKeyHex[2:], []string{"100.64.40.7/32"}
	pass.Name, pass.DNSName = "visitor", "visitor.example.com"
	pass.ACL = devicePolicyFor("100.64.40.7", "100.64.40.2", 9999, acl.ActionAccept)
	pass.EndsAt = ends.UTC().Format(time.RFC3339Nano)
	doc.Peers = append(doc.Peers, pass)
	doc.Version, doc.GeneratedAtUnix, doc.MaxStalenessSeconds = version, time.Now().Unix(), 86400
	doc.ACL = devicePolicyFor("100.64.40.1", "100.64.40.7", 8443, acl.ActionAccept)
	doc.Identities = []control.NetmapIdentity{{NodeID: "pass", PublicKeyHex: pass.PublicKeyHex, Addresses: []string{"100.64.40.7"}}}
	return doc
}

// served fails the test unless the pass is there, or gone, for everything that reads the document.
func (g *passGateway) served(t *testing.T, want bool) {
	t.Helper()
	pass := netip.MustParseAddr("100.64.40.7")
	peers := 2
	if want {
		peers = 3
	}
	if len(g.peers) != peers {
		t.Errorf("%d WireGuard peers, want %d", len(g.peers), peers)
	}
	if got := g.table.last().Decide(tcpTo("100.64.40.7", "100.64.40.2", 9999)) == nil; got != want {
		t.Errorf("forwarded for the pass: %v, want %v", got, want)
	}
	if msg, _ := resolve(t, g.names.last(), "visitor.example.com."); (msg.RCode == dnsmessage.RCodeSuccess) != want {
		t.Errorf("the name of the pass is answered %v, want there: %v", msg.RCode, want)
	}
	if got := g.lanAdmits(pass, 8443); got != want {
		t.Errorf("a port of the gateway is open to the pass: %v, want %v", got, want)
	}
	if got := g.whois.byAddress[pass] != ""; got != want {
		t.Errorf("local programs know the pass: %v, want %v", got, want)
	}
	if msg, _ := resolve(t, g.names.last(), "phone.example.com."); len(msg.Answers) != 1 {
		t.Error("the phone beside the pass is gone")
	}
}

func (g *passGateway) apply(t *testing.T, doc *control.NetmapResponse) {
	t.Helper()
	if err := g.Apply(doc, time.Now()); err != nil {
		t.Fatal(err)
	}
}

// restarted is a gateway that starts on what this one stored.
func (g *passGateway) restarted(t *testing.T, wall func() time.Time) *passGateway {
	t.Helper()
	r := newPassGateway(t)
	r.path, r.wall = g.path, wall
	now := time.Now()
	if wall != nil {
		now = wall()
	}
	if loaded, err := r.LoadPersisted(now); err != nil || !loaded {
		t.Fatalf("loaded %v, %v", loaded, err)
	}
	return r
}

func TestAPassEndsWithNoWordFromTheControlPlane(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, stop := context.WithCancel(t.Context())
		defer stop()
		g := newPassGateway(t)
		end := time.Now().Add(3*time.Hour + 3*time.Second)
		g.apply(t, passDoc(1, end))
		go g.WatchStaleness(ctx, stalenessCheckInterval)
		time.Sleep(time.Until(end) - time.Millisecond)
		synctest.Wait()
		g.served(t, true)
		time.Sleep(time.Millisecond)
		synctest.Wait()
		g.served(t, false)
		if g.placed != 2 {
			t.Errorf("the peers were set %d times, want once for the document and once for the end", g.placed)
		}

		time.Sleep(time.Hour)
		synctest.Wait()
		if g.placed != 2 {
			t.Errorf("the peers were set %d times: an end is dealt with once", g.placed)
		}
		g.restarted(t, nil).served(t, false)

		// The control plane answers again and has moved the end.
		g.apply(t, passDoc(2, time.Now().Add(time.Hour)))
		g.served(t, true)
		time.Sleep(time.Hour)
		synctest.Wait()
		g.served(t, false)
	})
}

func TestAnEndedPassStaysOutWhenAKeyIsRevoked(t *testing.T) {
	g := newPassGateway(t)
	g.apply(t, passDoc(1, time.Now().Add(-time.Second)))
	g.served(t, false)
	g.ApplyRevocations([]string{meshKeyHex}, 1)
	if len(g.peers) != 1 || g.peers[0].PublicKey != profileKeyHex {
		t.Fatalf("peers %+v, want only the phone", g.peers)
	}
	// And the end does not bring back the revoked one: the document has the version it was revoked at.
	g = newPassGateway(t)
	wall := time.Now()
	g.wall = func() time.Time { return wall }
	g.apply(t, passDoc(1, wall.Add(time.Hour)))
	g.ApplyRevocations([]string{meshKeyHex}, 1)
	wall = wall.Add(time.Hour)
	g.EnforceEnds()
	if len(g.peers) != 1 || g.peers[0].PublicKey != profileKeyHex {
		t.Fatalf("peers %+v, want only the phone", g.peers)
	}
}

func TestAPassComesBackWhenTheClockIsPutRight(t *testing.T) {
	g := newPassGateway(t)
	now := time.Now()
	wall := now.Add(48 * time.Hour)
	g.wall = func() time.Time { return wall }
	g.apply(t, passDoc(1, now.Add(time.Hour)))
	g.served(t, false)
	wall = now
	if next := g.EnforceEnds(); next > time.Hour {
		t.Errorf("looks again in %s", next)
	}
	g.served(t, true)
	// The computer slept through the end: no timer ran, the clock is right.
	wall = now.Add(5 * time.Hour)
	g.EnforceEnds()
	g.served(t, false)
}

func TestAClockInThePastDoesNotKeepAPass(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		start := time.Now()
		first := newPassGateway(t)
		first.apply(t, passDoc(1, start.Add(3*time.Hour)))
		time.Sleep(2 * time.Hour)
		first.StillCurrent(time.Now())

		booted := time.Now()
		in1970 := func() time.Time { return time.Unix(100, 0).Add(time.Since(booted)) }
		g := first.restarted(t, in1970)
		if next := g.EnforceEnds(); next != time.Hour {
			t.Errorf("the pass has %s left, want the hour since the control plane last answered", next)
		}
		g.served(t, true)
		time.Sleep(time.Hour)
		g.EnforceEnds()
		g.served(t, false)

		// A confirmation made while the clock was ahead does not end it for a clock that is right.
		first.StillCurrent(start.Add(9 * time.Hour))
		first.restarted(t, func() time.Time { return start.Add(150 * time.Minute) }).served(t, true)
	})
}

func TestAnEndNobodyCanReadHasCome(t *testing.T) {
	g := newPassGateway(t)
	doc := passDoc(1, time.Now().Add(time.Hour))
	doc.Peers[2].EndsAt = "tomorrow"
	g.apply(t, doc)
	g.served(t, false)
}

func TestARefusedRemovalOfAnEndedPassIsTriedAgain(t *testing.T) {
	g := newPassGateway(t)
	wall := time.Now()
	g.wall = func() time.Time { return wall }
	g.apply(t, passDoc(1, wall.Add(time.Hour)))
	set := g.setPeers
	g.setPeers = func([]dataplane.Peer) error { return io.ErrClosedPipe }
	wall = wall.Add(time.Hour)
	g.EnforceEnds()
	g.setPeers = set
	g.EnforceEnds()
	g.served(t, false)
}

func TestAnEndDoesNotUndoFailingClosed(t *testing.T) {
	g := newPassGateway(t)
	wall := time.Now()
	g.wall = func() time.Time { return wall }
	g.apply(t, passDoc(1, wall.Add(time.Hour)))
	g.Exclude()
	wall = wall.Add(2 * time.Hour)
	g.EnforceEnds()
	if len(g.peers) != 0 {
		t.Fatalf("%d peers came back on a node that is out of the mesh", len(g.peers))
	}
}

// Two real devices: the connection that is open at the end carries nothing more.
func TestAnOpenConnectionDiesWithThePass(t *testing.T) {
	gw, visitor := newOverlayNode(t, "100.64.41.1/10"), newOverlayNode(t, "100.64.41.2/10")
	mg, mv := managerFor(t, gw), managerFor(t, visitor)
	entry := visitor.peerEntry("pass")
	end := time.Now().Add(4 * time.Second)
	entry.EndsAt = end.UTC().Format(time.RFC3339Nano)
	if err := mg.Apply(netmapFor(1, gw.addr, allowAllPolicy("gw", gw.addr, visitor.addr), entry), time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := mv.Apply(netmapFor(1, visitor.addr, allowAllPolicy("pass", visitor.addr, gw.addr), gw.peerEntry("gw")), time.Now()); err != nil {
		t.Fatal(err)
	}
	go mg.WatchStaleness(t.Context(), stalenessCheckInterval)
	ln, err := gw.dev.Listen("tcp", "100.64.41.1:7000")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() { _, _ = io.Copy(c, c) }()
		}
	}()
	c, err := visitor.dev.DialContext(t.Context(), "tcp", "100.64.41.1:7000")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	echo := func(c net.Conn) error {
		_ = c.SetDeadline(time.Now().Add(time.Second))
		if _, err := c.Write([]byte("x")); err != nil {
			return err
		}
		_, err := io.ReadFull(c, make([]byte, 1))
		return err
	}
	if err := echo(c); err != nil {
		t.Fatalf("before the end: %v", err)
	}
	time.Sleep(time.Until(end) + 200*time.Millisecond)
	if got := peerCount(t, gw.dev); got != 0 {
		t.Fatalf("%d peers on the device after the end", got)
	}
	if err := echo(c); err == nil {
		t.Fatal("the open connection still answers after the end")
	}
}

// The resolver knows a pass by either of its addresses. The other devices keep the names from outside.
func TestTheDataPlaneIsToldWhichDeviceIsAPass(t *testing.T) {
	g := newPassGateway(t)
	doc := passDoc(1, time.Now().Add(time.Hour))
	doc.Peers[2].AllowedIPs = append(doc.Peers[2].AllowedIPs, "fd7a:115c:a1e0::4007/128")
	g.apply(t, doc)
	for address, want := range map[string]bool{"100.64.40.7": true, "fd7a:115c:a1e0::4007": true, "100.64.40.9": false} {
		if got := g.table.last().IsPass(netip.MustParseAddr(address)); got != want {
			t.Errorf("%s is a pass: %v, want %v", address, got, want)
		}
	}
}
