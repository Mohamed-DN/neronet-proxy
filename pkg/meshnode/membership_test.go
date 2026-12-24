package meshnode

import (
	"encoding/json"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
	"github.com/sovereign/proxy/v4/pkg/membership"
	"github.com/sovereign/proxy/v4/pkg/sigbundle"
)

// ownKey is the key of the node with the guard: that of the device a.
var ownKey = strings.Repeat("a", 64)

// guarded is a node that obeys the owner's list, and what its data plane was given last.
type guarded struct {
	*netmapManager
	peers []dataplane.Peer
}

func newGuarded(t *testing.T, dir string, p MembershipParams) *guarded {
	t.Helper()
	guard, err := newMembershipGuard(p, filepath.Join(dir, "id.key"), ownKey)
	if err != nil {
		t.Fatal(err)
	}
	g := &guarded{}
	g.netmapManager = &netmapManager{membership: guard, whois: newWhoisState(), netfilter: acl.NewNetstackFilter(), path: filepath.Join(dir, netmapFileName), revoked: map[string]uint64{}}
	g.setPeers = func(peers []dataplane.Peer) error { g.peers = peers; return nil }
	return g
}

func (g *guarded) sees() string {
	var keys []string
	for _, p := range g.peers {
		keys = append(keys, p.PublicKey[:1])
	}
	return strings.Join(keys, "")
}

func listed(key string) membership.Device {
	return membership.Device{NodeID: "pk_" + key, PublicKeyHex: strings.Repeat(key, 64), Addresses: []string{"100.64.0.1" + string(key[0]-'a'+'0') + "/32"}}
}

func TestANodeObeysTheNewestListOfTheOwner(t *testing.T) {
	dir := t.TempDir()
	owner, _ := sigbundle.GenerateKey()
	thief, _ := sigbundle.GenerateKey()
	keys := filepath.Join(dir, "owner.json")
	public, _ := json.Marshal(owner.Signer("owner"))
	if err := os.WriteFile(keys, public, 0o600); err != nil {
		t.Fatal(err)
	}
	sign := func(key *sigbundle.PrivateKey, org string, serial uint64, members ...string) string {
		l := &membership.List{Organization: org, Serial: serial}
		for _, m := range members {
			l.Devices = append(l.Devices, listed(m))
		}
		data, err := membership.Sign(key, l)
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	version := uint64(0)
	// The control plane always claims that a, b and c are peers.
	send := func(g *guarded, list string) {
		t.Helper()
		version++
		doc := &control.NetmapResponse{Version: version, MembershipList: list}
		for _, k := range []string{"a", "b", "c"} {
			d := listed(k)
			doc.Peers = append(doc.Peers, control.NetmapPeer{NodeID: d.NodeID, PublicKeyHex: d.PublicKeyHex, AllowedIPs: d.Addresses})
		}
		if err := g.Apply(doc, time.Now()); err != nil {
			t.Fatal(err)
		}
	}
	expect := func(g *guarded, step, want string) {
		t.Helper()
		if got := g.sees(); got != want {
			t.Fatalf("%s: the node has peers %q, want %q", step, got, want)
		}
	}

	free := newGuarded(t, t.TempDir(), MembershipParams{})
	send(free, "")
	expect(free, "a node that obeys no list", "abc")

	g := newGuarded(t, dir, MembershipParams{KeysPath: keys})
	send(g, "")
	expect(g, "before any list", "")
	send(g, sign(thief, "org", 1, "a", "b", "c"))
	expect(g, "a list by someone else", "")
	send(g, sign(owner, "org", 2, "a", "b"))
	expect(g, "the owner's list", "ab")
	send(g, sign(owner, "org", 3, "a"))
	expect(g, "b was taken off", "a")
	send(g, sign(owner, "org", 2, "a", "b"))
	expect(g, "an old list again", "a")
	send(g, sign(owner, "other-org", 9, "a", "b", "c"))
	expect(g, "the owner's list for another network", "a")
	send(g, "")
	expect(g, "the list withheld", "a")
	g.ApplyRevocations([]string{strings.Repeat("f", 64)}, version)
	expect(g, "a revocation rebuilds the peers", "a")

	again := newGuarded(t, dir, MembershipParams{KeysPath: keys})
	if ok, err := again.LoadPersisted(time.Now()); err != nil || !ok {
		t.Fatal(ok, err)
	}
	expect(again, "after a restart without the control plane", "a")
	send(again, sign(owner, "org", 2, "a", "b"))
	expect(again, "an old list after a restart", "a")

	warn := newGuarded(t, t.TempDir(), MembershipParams{KeysPath: keys, WarnOnly: true})
	send(warn, sign(owner, "org", 4, "a"))
	expect(warn, "warnings only", "abc")
}

func TestANodeWithoutUsableOwnerKeysDoesNotStart(t *testing.T) {
	if _, err := newMembershipGuard(MembershipParams{KeysPath: filepath.Join(t.TempDir(), "missing")}, "id", ownKey); err == nil {
		t.Fatal("it would have run unchecked")
	}
}

// Strangers who reach a VLESS gateway are passed on to a server the netmap names. It must not be the control plane
// that chooses it, or it could be a machine on the gateway's own network.
func TestAGuardedGatewayServesVLESSOnlyWithTheOperatorsServer(t *testing.T) {
	dir := t.TempDir()
	owner, _ := sigbundle.GenerateKey()
	keys := filepath.Join(dir, "owner.json")
	public, _ := json.Marshal(owner.Signer("owner"))
	_ = os.WriteFile(keys, public, 0o600)
	for _, c := range []struct {
		allowed, sent string
		served        bool
	}{
		{"", "www.example.com:443", false},
		{"www.example.com:443", "192.168.1.10:445", false},
		{"www.example.com:443", "www.example.com:443", true},
	} {
		g, err := newMembershipGuard(MembershipParams{KeysPath: keys, VLESSDest: c.allowed}, filepath.Join(dir, "id.key"), ownKey)
		if err != nil {
			t.Fatal(err)
		}
		vless := reality()
		vless.Dest = c.sent
		doc := vlessDoc(vless)
		if got := g.admit(doc).Self.Vless != nil; got != c.served {
			t.Errorf("allowed %q, sent %q: served %v", c.allowed, c.sent, got)
		}
		if doc.Self.Vless == nil {
			t.Error("the document that arrived was changed")
		}
	}
}

func TestTheOperatorCanNameTheOrganization(t *testing.T) {
	dir := t.TempDir()
	owner, _ := sigbundle.GenerateKey()
	keys := filepath.Join(dir, "owner.json")
	public, _ := json.Marshal(owner.Signer("owner"))
	_ = os.WriteFile(keys, public, 0o600)
	list := func(org string) *control.NetmapResponse {
		data, _ := membership.Sign(owner, &membership.List{Organization: org, Serial: 1})
		return &control.NetmapResponse{MembershipList: string(data)}
	}
	guard := func(org string) *membershipGuard {
		g, err := newMembershipGuard(MembershipParams{KeysPath: keys, Organization: org}, filepath.Join(dir, "id.key"), ownKey)
		if err != nil {
			t.Fatal(err)
		}
		return g
	}
	g := guard("new")
	if g.admit(list("old")); g.list != nil {
		t.Fatal("a list for another organization was taken as the first one")
	}
	g = guard("")
	g.admit(list("old"))
	// The node moves: without the setting the stored list would refuse the new organization for good.
	g = guard("new")
	if g.admit(list("new")); g.list == nil || g.list.Organization != "new" {
		t.Fatalf("list in force: %+v", g.list)
	}
}

// A control plane that was taken over cannot lead a page of the owner to another program.
func TestThePagesOfTheDoorAreThoseTheOwnerSigned(t *testing.T) {
	dir := t.TempDir()
	owner, _ := sigbundle.GenerateKey()
	keys := filepath.Join(dir, "owner.json")
	public, _ := json.Marshal(owner.Signer("owner"))
	if err := os.WriteFile(keys, public, 0o600); err != nil {
		t.Fatal(err)
	}
	node := listed("a")
	node.Pages = []membership.Page{{Name: "photos.home.example.org", At: "100.127.0.1", Scheme: "http", Address: "127.0.0.1:2342"}}
	list, err := membership.Sign(owner, &membership.List{Organization: "org", Serial: 1, Devices: []membership.Device{node}})
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		address string
		warn    bool
		want    string
	}{{"127.0.0.1:2342", false, "door_closed"}, {"127.0.0.1:9200", false, "unsigned"}, {"127.0.0.1:9200", true, "door_closed"}} {
		g, err := newMembershipGuard(MembershipParams{KeysPath: keys, WarnOnly: c.warn}, filepath.Join(dir, "id.key"), ownKey)
		if err != nil {
			t.Fatal(err)
		}
		w, err := newDoorway(filepath.Join(dir, "door.sock"), filepath.Join(dir, "pages.json"), acl.NewNetstackFilter(), newWhoisState())
		if err != nil {
			t.Fatal(err)
		}
		w.programs = []netip.AddrPort{netip.MustParseAddrPort("127.0.0.1:2342"), netip.MustParseAddrPort("127.0.0.1:9200")}
		doc := &control.NetmapResponse{MembershipList: string(list), Self: control.NetmapSelf{DoorPages: []control.DoorPage{
			{ID: "svc", Name: "photos.home.example.org", Scheme: "http", Address: c.address}}}}
		if err := w.write(g.admit(doc).Self.DoorPages); err != nil {
			t.Fatal(err)
		}
		raw, _ := os.ReadFile(w.list)
		if opened := strings.Contains(string(raw), c.address); opened != (c.want != "unsigned") {
			t.Errorf("%+v: the door reads %s", c, raw)
		}
		if got := w.states(); len(got) != 1 || got[0].State != c.want {
			t.Errorf("%+v: said %v", c, got)
		}
		if doc.Self.DoorPages[0].Unsigned {
			t.Error("the document that arrived was changed")
		}
	}
}

// The console leaves off the list what a node that checks it has not said it knows, so each has to be announced.
func TestANodeThatChecksTheListSaysWhatItKnowsOnIt(t *testing.T) {
	all := []string{control.MembershipCapability, control.SignedPagesCapability, control.SignedHomesCapability}
	if got := withMembership(control.CapabilityDesc{}, MembershipParams{KeysPath: "keys"}).Capabilities; !slices.Equal(got, all) {
		t.Errorf("announced: %q", got)
	}
	if got := withMembership(control.CapabilityDesc{}, MembershipParams{}).Capabilities; len(got) != 0 {
		t.Errorf("a node without a list announces %q", got)
	}
}
