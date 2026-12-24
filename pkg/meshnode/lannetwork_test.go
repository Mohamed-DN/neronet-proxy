package meshnode

import (
	"net"
	"net/netip"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
)

func prefixes(list ...string) []netip.Prefix {
	var out []netip.Prefix
	for _, p := range list {
		out = append(out, netip.MustParsePrefix(p))
	}
	return out
}

func TestCarryingANetworkWholeNeedsItsOwnWord(t *testing.T) {
	networks := prefixes("192.168.1.0/24")
	for _, c := range []struct {
		allowed string
		want    bool
	}{{"", false}, {"false", false}, {"true", true}, {" TRUE ", true}} {
		w, err := parseLANWhole(c.allowed, "192.168.1.10, 192.168.1.128/25")
		if err != nil {
			t.Fatal(err)
		}
		d := withLANNetworks(control.CapabilityDesc{}, networks, w)
		if d.LANWhole != c.want || (newLANCarrier(networks, w, LANOwn{}) != nil) != c.want {
			t.Errorf("%q: said %v", c.allowed, d.LANWhole)
		}
		if !slices.Contains(d.Capabilities, LANNetworkCapability) {
			t.Error("the node does not say that it knows home networks")
		}
		if withLANNetworks(control.CapabilityDesc{}, nil, w).LANWhole {
			t.Error("a node with no network offers one")
		}
	}
	for _, bad := range [][2]string{{"yes", ""}, {"true", "router"}, {"true", "fd00::1"}, {"true", "192.168.1.0/33"}} {
		if _, err := parseLANWhole(bad[0], bad[1]); err == nil {
			t.Errorf("%q was accepted", bad)
		}
	}
}

func lanDocument(networks ...control.LANNetwork) *control.NetmapResponse {
	return &control.NetmapResponse{Self: control.NetmapSelf{LANNetworks: networks}}
}

func TestACarrierKeepsToWhatItsMachineOffers(t *testing.T) {
	c := newLANCarrier(prefixes("192.168.0.0/23"), LANWhole{Allowed: true, Except: prefixes("192.168.1.10/32")}, LANOwn{})
	c.local = func() []netip.Prefix { return []netip.Prefix{netip.MustParsePrefix("192.168.1.7/24")} }
	client := control.LANClient{NodeID: "phone", Addresses: []string{"100.64.0.9", "192.168.1.9"}}
	nobody := func(control.NetmapPeer) bool { return false }

	table, refused := c.lanTable(lanDocument(control.LANNetwork{Network: "192.168.1.0/24", Mapped: "100.112.1.0/24", Clients: []control.LANClient{client}}), nobody)
	if len(refused) != 0 || len(table.Homes) != 1 {
		t.Fatalf("%v, %d network(s)", refused, len(table.Homes))
	}
	if got := table.Homes[0].Clients; len(got) != 1 {
		t.Errorf("an address outside the mesh is a client: %v", got)
	}
	for address, want := range map[string]bool{
		"192.168.1.7": true, "192.168.1.10": true, "192.168.1.0": true, "192.168.1.255": true, "192.168.1.1": false, "192.168.1.50": false,
	} {
		if got := table.Refused(netip.MustParseAddr(address)); got != want {
			t.Errorf("%s refused: %v, want %v", address, got, want)
		}
	}
	for why, n := range map[string]control.LANNetwork{
		"not offered":         {Network: "192.168.2.0/24", Mapped: "100.112.1.0/24"},
		"wider than offered":  {Network: "192.168.0.0/22", Mapped: "100.112.0.0/22"},
		"another size":        {Network: "192.168.1.0/24", Mapped: "100.112.0.0/23"},
		"over the devices":    {Network: "192.168.1.0/24", Mapped: "100.64.0.0/24"},
		"out of the mesh":     {Network: "192.168.1.0/24", Mapped: "8.8.8.0/24"},
		"no network":          {Network: "", Mapped: "100.112.1.0/24"},
		"the internet, whole": {Network: "0.0.0.0/0", Mapped: "0.0.0.0/0"},
	} {
		if table, refused := c.lanTable(lanDocument(n), nobody); len(table.Homes) != 0 || len(refused) != 1 {
			t.Errorf("%s: opened", why)
		}
	}
	var none *lanCarrier
	if table, refused := none.lanTable(lanDocument(control.LANNetwork{Network: "192.168.1.0/24", Mapped: "100.112.1.0/24"}), nobody); len(table.Homes) != 0 || len(refused) != 1 {
		t.Error("a machine that offers nothing opened its network")
	}
}

// The address of everybody at home is no thing at home, whatever size was offered or opened.
func TestNobodyReachesEverybodyAtHome(t *testing.T) {
	for _, c := range []struct{ offered, opened, local string }{
		{"192.168.0.0/16", "192.168.0.0/16", "192.168.1.7/24"},
		{"192.168.1.0/24", "192.168.1.254/31", "172.17.0.2/16"},
		{"192.168.1.0/24", "192.168.1.255/32", "172.17.0.2/16"},
	} {
		carrier := newLANCarrier(prefixes(c.offered), LANWhole{Allowed: true}, LANOwn{})
		carrier.local = func() []netip.Prefix { return []netip.Prefix{netip.MustParsePrefix(c.local)} }
		opened := netip.MustParsePrefix(c.opened)
		refused := carrier.refused([]dataplane.LANHome{{Real: opened}})
		if !refused(netip.MustParseAddr("192.168.1.255")) {
			t.Errorf("%s of %s opens 192.168.1.255", c.opened, c.offered)
		}
		if refused(netip.MustParseAddr("192.168.1.254")) {
			t.Errorf("%s of %s keeps 192.168.1.254 closed", c.opened, c.offered)
		}
	}
}

func TestARevokedDeviceLosesTheHomeAtOnce(t *testing.T) {
	m := managerFor(t, newOverlayNode(t, "100.64.0.81/10"))
	m.carrier = newLANCarrier(prefixes("192.168.1.0/24"), LANWhole{Allowed: true}, LANOwn{})
	var got *dataplane.LANTable
	m.setLAN = func(table *dataplane.LANTable) error { got = table; return nil }
	doc := lanDocument(control.LANNetwork{Network: "192.168.1.0/24", Mapped: "100.112.1.0/24", Clients: []control.LANClient{
		{NodeID: "laptop", Addresses: []string{"100.64.0.9"}}, {NodeID: "phone", Addresses: []string{"100.64.0.10"}},
		{NodeID: "tablet", Addresses: []string{"100.64.0.11"}},
	}})
	doc.Peers = []control.NetmapPeer{{NodeID: "laptop", PublicKeyHex: strings.Repeat("a", 64), AllowedIPs: []string{"100.64.0.9/32"}}}
	// A phone behind a gateway is no peer here.
	doc.Identities = []control.NetmapIdentity{{NodeID: "phone", PublicKeyHex: strings.Repeat("b", 64), Via: "gateway"}}
	m.peers, m.transportDocument = doc.Peers, doc
	m.installLAN(doc, nil, nil)
	if len(got.Homes) != 1 || len(got.Homes[0].Clients) != 3 {
		t.Fatalf("%+v", got.Homes)
	}
	m.ApplyRevocations([]string{strings.Repeat("a", 64), strings.Repeat("b", 64)}, 8)
	if clients := got.Homes[0].Clients; len(clients) != 1 {
		t.Errorf("after the revocation: %v", clients)
	}
}

func TestTheDocumentSaysWhoUsesWhichHome(t *testing.T) {
	m := managerFor(t, newOverlayNode(t, "100.64.0.81/10"))
	var got *dataplane.LANTable
	m.setLAN = func(table *dataplane.LANTable) error { got = table; return nil }
	access := []control.LANAccess{{Mapped: "100.112.1.0/24", Rules: []control.InternetRule{{CIDR: "not a network", Action: "ACCEPT"}}}, {Mapped: "100.64.0.0/10"}}
	doc := &control.NetmapResponse{Peers: []control.NetmapPeer{
		{NodeID: "phone", Profile: true, PublicKeyHex: strings.Repeat("a", 64), AllowedIPs: []string{"100.64.0.9/32", "fd7a:115c:a1e0::9/128"}, LANAccess: access},
		{NodeID: "revoked", Profile: true, PublicKeyHex: strings.Repeat("b", 64), AllowedIPs: []string{"100.64.0.10/32"}, LANAccess: access},
		{NodeID: "server", PublicKeyHex: strings.Repeat("c", 64), AllowedIPs: []string{"100.64.0.11/32"}, LANAccess: access},
	}}
	doc.Self.LANAccess = access
	m.installLAN(doc, []dataplane.Peer{{PublicKey: strings.Repeat("a", 64), Profile: true}, {PublicKey: strings.Repeat("c", 64)}}, nil)
	if len(got.Devices) != 1 || len(got.Devices[netip.MustParseAddr("100.64.0.9")]) != 1 || len(got.Own) != 1 {
		t.Fatalf("devices %v, own %v", got.Devices, got.Own)
	}
	if rules := got.Own[0].Rules; len(rules) == 0 || rules[0].Accept || !rules[0].Prefix.Contains(netip.MustParseAddr("100.112.1.1")) {
		t.Errorf("a rule nobody can read opened something: %v", rules)
	}
	if err := m.failClosedLocked(); err != nil {
		t.Fatal(err)
	}
	if len(got.Devices)+len(got.Own)+len(got.Homes) != 0 {
		t.Error("a node out of the network keeps the home networks")
	}
}

func TestADeviceThatIsLetInAgainHasTheHomeAgain(t *testing.T) {
	a, b := newOverlayNode(t, "100.64.0.82/10"), newOverlayNode(t, "100.64.0.83/10")
	m := managerFor(t, a)
	m.carrier = newLANCarrier(prefixes("192.168.1.0/24"), LANWhole{Allowed: true}, LANOwn{})
	var got *dataplane.LANTable
	m.setLAN = func(table *dataplane.LANTable) error { got = table; return nil }
	apply := func(version uint64, revoked ...string) int {
		t.Helper()
		doc := netmapFor(version, a.addr, allowAllPolicy("a", a.addr, b.addr), b.peerEntry("b"))
		doc.RevokedKeys = revoked
		doc.Self.LANNetworks = []control.LANNetwork{{Network: "192.168.1.0/24", Mapped: "100.112.1.0/24",
			Clients: []control.LANClient{{NodeID: "b", Addresses: []string{b.addr.String()}}}}}
		if err := m.Apply(doc, time.Now()); err != nil {
			t.Fatal(err)
		}
		return len(got.Homes[0].Clients)
	}
	if n := apply(5); n != 1 {
		t.Fatalf("%d device(s) at first", n)
	}
	m.ApplyRevocations([]string{b.keyHex()}, 6)
	if n := len(got.Homes[0].Clients); n != 0 {
		t.Fatalf("%d device(s) after the revocation", n)
	}
	if n := apply(7); n != 1 {
		t.Errorf("%d device(s) after it was lifted", n)
	}
	if n := apply(8, b.keyHex()); n != 0 {
		t.Errorf("%d device(s) with the document that revokes the key", n)
	}
}

// A node in a container does not see the computer it runs on, which has the console and more.
func TestTheComputerAroundAContainerStaysClosed(t *testing.T) {
	own, err := parseLANOwn("192.168.1.10, 10.0.0.2", " 192.168.1.10:2283")
	if err != nil {
		t.Fatal(err)
	}
	lan := newLANShares(prefixes("192.168.1.0/24"), netip.Addr{}, net.Listen, everybody)
	lan.own, lan.around = func() []netip.Addr { return nil }, own
	for at, want := range map[string]bool{
		"192.168.1.50:80": true, "192.168.1.10:443": false, "192.168.1.10:2283": true, "10.0.0.2:80": false,
	} {
		if got := lan.offers(netip.MustParseAddrPort(at)); got != want {
			t.Errorf("%s: %v", at, got)
		}
	}
	refused := newLANCarrier(prefixes("192.168.1.0/24"), LANWhole{Allowed: true}, own).refused(nil)
	if !refused(netip.MustParseAddr("192.168.1.10")) || refused(netip.MustParseAddr("192.168.1.50")) {
		t.Error("the whole network opens the computer around the node, or not the rest")
	}
	for _, bad := range [][2]string{{"192.168.1.0/24", ""}, {"::1", ""}, {"", "192.168.1.10"}, {"", "192.168.1.10:0"}, {"", "nas:80"}} {
		if _, err := parseLANOwn(bad[0], bad[1]); err == nil {
			t.Errorf("%q was taken", bad)
		}
	}
}
