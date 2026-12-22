package meshnode

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
	"github.com/sovereign/proxy/v4/pkg/membership"
	"github.com/sovereign/proxy/v4/pkg/sigbundle"
)

// guarded is a node that obeys the owner's list, and what its data plane was given last.
type guarded struct {
	*netmapManager
	peers []dataplane.Peer
}

func newGuarded(t *testing.T, dir string, p MembershipParams) *guarded {
	t.Helper()
	guard, err := newMembershipGuard(p, filepath.Join(dir, "id.key"))
	if err != nil {
		t.Fatal(err)
	}
	g := &guarded{}
	g.netmapManager = &netmapManager{membership: guard, netfilter: acl.NewNetstackFilter(), path: filepath.Join(dir, netmapFileName), revoked: map[string]uint64{}}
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
	if _, err := newMembershipGuard(MembershipParams{KeysPath: filepath.Join(t.TempDir(), "missing")}, "id"); err == nil {
		t.Fatal("it would have run unchecked")
	}
}
