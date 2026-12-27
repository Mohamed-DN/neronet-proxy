package meshnode

import (
	"context"
	"io"
	"net"
	"net/netip"
	"path/filepath"
	"testing"
	"testing/synctest"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
)

const (
	phoneAddress  = "100.64.40.9"
	serverAddress = "100.64.40.2"
)

func portRule(peer string, port uint16, action acl.Action, until string) acl.CompiledFilterRule {
	return acl.CompiledFilterRule{AllowedPeerVIP: net.ParseIP(peer), Protocol: acl.ProtocolTCP,
		PortRanges: []acl.PortRange{{Start: port, End: port}}, Action: action, Until: until}
}

// serviceInAnOpenNetwork is how the control plane writes a service on a port for one peer: it may until then, nobody else
// may, and everything else is open.
func serviceInAnOpenNetwork(self, peer string, port uint16, until string) *acl.CompiledPeerPolicy {
	all := acl.CompiledFilterRule{AllowedPeerVIP: net.ParseIP(peer), Protocol: acl.ProtocolALL,
		PortRanges: []acl.PortRange{{Start: 0, End: 65535}}, Action: acl.ActionAccept}
	rules := []acl.CompiledFilterRule{portRule(peer, port, acl.ActionAccept, until), portRule(peer, port, acl.ActionDrop, ""), all}
	return &acl.CompiledPeerPolicy{OverlayIPv4: net.ParseIP(self), InboundRules: rules, OutboundRules: rules}
}

type ruleGateway struct {
	*passGateway
	homes *dataplane.LANTable
	// judged is whether the phone could use port 8443 when the open pages were looked at last.
	judged bool
}

func newRuleGateway(t *testing.T) *ruleGateway {
	g := &ruleGateway{passGateway: newPassGateway(t)}
	g.carrier = newLANCarrier(prefixes("192.168.1.0/24"), LANWhole{Allowed: true}, LANOwn{})
	g.setLAN = func(table *dataplane.LANTable) error { g.homes = table; return nil }
	g.judgePages = func() { g.judged = g.lanAdmits(netip.MustParseAddr(phoneAddress), 8443) }
	return g
}

// ruleDoc gives the phone everything that can end, all of it until then, and the laptop the same without an end.
func ruleDoc(version uint64, until string) *control.NetmapResponse {
	doc := namedDoc()
	doc.Version, doc.GeneratedAtUnix, doc.MaxStalenessSeconds = version, time.Now().Unix(), 86400
	doc.ACL = serviceInAnOpenNetwork("100.64.40.1", phoneAddress, 8443, until)
	doc.Peers[1].ACL = serviceInAnOpenNetwork(phoneAddress, serverAddress, 9999, until)
	access := []control.LANAccess{{Mapped: "100.112.2.0/24", Until: until}, {Mapped: "100.112.3.0/24"}}
	doc.Peers[1].LANAccess, doc.Self.LANAccess = access, access
	doc.Self.LANNetworks = []control.LANNetwork{{Network: "192.168.1.0/24", Mapped: "100.112.1.0/24", Clients: []control.LANClient{
		{NodeID: "phone", Addresses: []string{phoneAddress}, Until: until}, {NodeID: "laptop", Addresses: []string{"100.64.40.8"}},
	}}}
	doc.Self.SharedScreen = &control.SharedScreen{People: []control.ScreenGuest{{ID: "u1", Until: until}, {ID: "u2"}},
		Devices: []control.ScreenGuest{{ID: "phone", Until: until}, {ID: "laptop"}}}
	return doc
}

func (g *ruleGateway) open(t *testing.T, want bool) {
	t.Helper()
	g.applyMu.Lock()
	defer g.applyMu.Unlock()
	phone := netip.MustParseAddr(phoneAddress)
	n := 1
	if want {
		n = 2
	}
	if got := g.table.last().Decide(tcpTo(phoneAddress, serverAddress, 9999)) == nil; got != want {
		t.Errorf("forwarded for the phone: %v, want %v", got, want)
	}
	if got := g.lanAdmits(phone, 8443); got != want {
		t.Errorf("a port of the gateway is open to the phone: %v, want %v", got, want)
	}
	if g.judged != want {
		t.Errorf("the open pages were judged by a policy that lets the phone in: %v, want %v", g.judged, want)
	}
	if got := len(g.homes.Homes[0].Clients); got != n {
		t.Errorf("%d devices may use the home of this node, want %d", got, n)
	}
	if got := len(g.homes.Devices[phone]); got != n {
		t.Errorf("the phone may use %d homes elsewhere, want %d", got, n)
	}
	if got := len(g.homes.Own); got != n {
		t.Errorf("this node may use %d homes elsewhere, want %d", got, n)
	}
	if s := g.whois.screen; len(s.People) != n || len(s.Devices) != n {
		t.Errorf("the screen lets %+v in, want %d of each", *s, n)
	}
	// What has no end stays, and no peer goes.
	if g.table.last().Decide(tcpTo(phoneAddress, serverAddress, 9998)) != nil || !g.lanAdmits(phone, 8444) || len(g.peers) != 2 {
		t.Error("more ended than what had an end")
	}
}

func TestARuleEndsWithNoWordFromTheControlPlane(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, stop := context.WithCancel(t.Context())
		defer stop()
		g := newRuleGateway(t)
		end := time.Now().Add(3*time.Hour + 3*time.Second)
		stamp := func(at time.Time) string { return at.UTC().Format(time.RFC3339) }
		g.apply(t, ruleDoc(1, stamp(end)))
		go g.WatchStaleness(ctx, stalenessCheckInterval)
		time.Sleep(time.Until(end) - time.Millisecond)
		synctest.Wait()
		g.open(t, true)
		time.Sleep(time.Millisecond)
		synctest.Wait()
		g.open(t, false)
		time.Sleep(time.Hour)
		synctest.Wait()
		if g.placed != 2 {
			t.Errorf("the document was put in force %d times, want once and once for the end", g.placed)
		}

		again := newRuleGateway(t)
		again.path = g.path
		if loaded, err := again.LoadPersisted(time.Now()); err != nil || !loaded {
			t.Fatalf("loaded %v, %v", loaded, err)
		}
		again.open(t, false)

		// A document that differs in the end alone.
		g.apply(t, ruleDoc(2, stamp(time.Now().Add(time.Hour))))
		g.open(t, true)
		time.Sleep(time.Hour)
		synctest.Wait()
		g.open(t, false)
		g.apply(t, ruleDoc(3, ""))
		g.open(t, true)
	})
}

func TestARuleWithAnEndNobodyCanReadIsClosed(t *testing.T) {
	g := newRuleGateway(t)
	g.apply(t, ruleDoc(1, "tomorrow"))
	g.open(t, false)
}

// The end of a refusal would open something, so it has none, whatever the document says.
func TestARefusalNeverEnds(t *testing.T) {
	g := newRuleGateway(t)
	doc := ruleDoc(1, time.Now().Add(-time.Hour).UTC().Format(time.RFC3339))
	for _, p := range []*acl.CompiledPeerPolicy{doc.ACL, doc.Peers[1].ACL} {
		for i := range p.InboundRules {
			p.InboundRules[i].Until = p.InboundRules[0].Until
			if p.InboundRules[i].Protocol == acl.ProtocolALL {
				p.InboundRules[i].Until = ""
			}
		}
	}
	g.apply(t, doc)
	g.open(t, false)
}

// What the network still lets in behind a rule that ended decides, as if that rule had never been there.
func TestALaterEndForTheSamePortCounts(t *testing.T) {
	g := newRuleGateway(t)
	wall := time.Now()
	g.wall = func() time.Time { return wall }
	doc := ruleDoc(1, "")
	doc.ACL.InboundRules = append([]acl.CompiledFilterRule{
		portRule(phoneAddress, 8443, acl.ActionAccept, wall.Add(time.Hour).UTC().Format(time.RFC3339)),
		portRule(phoneAddress, 8443, acl.ActionAccept, wall.Add(2*time.Hour).UTC().Format(time.RFC3339)),
	}, doc.ACL.InboundRules[1:]...)
	g.apply(t, doc)
	for hours, want := range []bool{true, true, false} {
		wall = wall.Truncate(time.Second).Add(time.Duration(min(hours, 1)) * time.Hour)
		g.EnforceEnds()
		if got := g.lanAdmits(netip.MustParseAddr(phoneAddress), 8443); got != want {
			t.Errorf("after %d h: open %v, want %v", hours, got, want)
		}
	}
}

// A clock that starts in 1970 at every restart, and no control plane: the end comes all the same.
func TestTheTimeGoesOnOverRestartsWithoutAClock(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := newPassGateway(t)
		start := time.Now()
		g.apply(t, passDoc(1, start.Add(3*time.Hour)))
		for range 4 {
			booted := time.Now()
			g = g.restarted(t, func() time.Time { return time.Unix(100, 0).Add(time.Since(booted)) })
			g.served(t, true)
			writes, before := 0, g.stored.KnownAtUnix
			for range 6 * 44 {
				time.Sleep(10 * time.Second)
				g.EnforceEnds()
				if known := g.stored.KnownAtUnix; known != before {
					writes, before = writes+1, known
				}
			}
			if writes != 4 {
				t.Fatalf("the time was stored %d times in 44 minutes, want once in ten", writes)
			}
		}
		// 176 minutes have gone by, and at most ten were lost at each restart.
		booted := time.Now()
		for range 3 { // one start that is soon followed by the next forgets nothing
			g = g.restarted(t, func() time.Time { return time.Unix(100, 0).Add(time.Since(booted)) })
		}
		if next := g.EnforceEnds(); next > 24*time.Minute {
			t.Errorf("the pass has %s left of three hours, after 176 minutes", next)
		}
		time.Sleep(24 * time.Minute)
		g.EnforceEnds()
		g.served(t, false)
	})
}

// Two real devices in an open network: the connection to the service carries nothing more, the one beside it goes on.
func TestAnOpenConnectionDiesWithItsRule(t *testing.T) {
	gw, visitor := newOverlayNode(t, "100.64.42.1/10"), newOverlayNode(t, "100.64.42.2/10")
	mg, mv := managerFor(t, gw), managerFor(t, visitor)
	end := time.Now().Add(5 * time.Second).Truncate(time.Second)
	policy := serviceInAnOpenNetwork("100.64.42.1", "100.64.42.2", 7000, end.UTC().Format(time.RFC3339))
	if err := mg.Apply(netmapFor(1, gw.addr, policy, visitor.peerEntry("visitor")), time.Now()); err != nil {
		t.Fatal(err)
	}
	// The other end never heard of the end.
	if err := mv.Apply(netmapFor(1, visitor.addr, allowAllPolicy("visitor", visitor.addr, gw.addr), gw.peerEntry("gw")), time.Now()); err != nil {
		t.Fatal(err)
	}
	go mg.WatchStaleness(t.Context(), stalenessCheckInterval)
	dial := func(address string) (net.Conn, error) {
		ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
		defer cancel()
		return visitor.dev.DialContext(ctx, "tcp", address)
	}
	echo := func(c net.Conn) error {
		_ = c.SetDeadline(time.Now().Add(time.Second))
		if _, err := c.Write([]byte("x")); err != nil {
			return err
		}
		_, err := io.ReadFull(c, make([]byte, 1))
		return err
	}
	var open []net.Conn
	for _, address := range []string{"100.64.42.1:7000", "100.64.42.1:7001"} {
		ln, err := gw.dev.Listen("tcp", address)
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
		c, err := dial(address)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = c.Close() }()
		if err := echo(c); err != nil {
			t.Fatalf("%s before the end: %v", address, err)
		}
		open = append(open, c)
	}
	time.Sleep(time.Until(end) + 200*time.Millisecond)
	if err := echo(open[0]); err == nil {
		t.Error("the open connection still answers after the end")
	}
	if c, err := dial("100.64.42.1:7000"); err == nil {
		_ = c.Close()
		t.Error("a new connection is let in after the end")
	}
	if err := echo(open[1]); err != nil {
		t.Errorf("the connection beside it is gone too: %v", err)
	}
}

// manyRules is the policy of a gateway with n rules for its phone, each with an end of its own.
func manyRules(n int, from time.Time) *control.NetmapResponse {
	doc := namedDoc()
	doc.Version, doc.GeneratedAtUnix = 1, from.Unix()
	doc.ACL = &acl.CompiledPeerPolicy{OverlayIPv4: net.ParseIP("100.64.40.1")}
	for i := range n {
		doc.ACL.InboundRules = append(doc.ACL.InboundRules,
			portRule(phoneAddress, uint16(i+1), acl.ActionAccept, from.Add(time.Duration(i+1)*time.Hour).UTC().Format(time.RFC3339)))
	}
	doc.Peers[1].ACL = doc.ACL
	return doc
}

func benchGateway(b *testing.B) (*netmapManager, *time.Time) {
	m := newNetmapManager(nil, nil, acl.NewNetstackFilter(), filepath.Join(b.TempDir(), "identity"), 51820, "", [32]byte{}, nil)
	m.setPeers = func([]dataplane.Peer) error { return nil }
	m.setForwarding = func(*dataplane.ForwardTable) {}
	wall := time.Now()
	m.wall = func() time.Time { return wall }
	if err := m.Apply(manyRules(5000, wall), wall); err != nil {
		b.Fatal(err)
	}
	return m, &wall
}

func BenchmarkLookAt5000Ends(b *testing.B) {
	m, _ := benchGateway(b)
	for b.Loop() {
		m.EnforceEnds()
	}
}

func BenchmarkOneOf5000Ends(b *testing.B) {
	m, wall := benchGateway(b)
	start, i := *wall, 0
	for b.Loop() {
		i++
		*wall = start.Add(time.Duration(i%4000+1) * time.Hour)
		m.EnforceEnds()
	}
}
