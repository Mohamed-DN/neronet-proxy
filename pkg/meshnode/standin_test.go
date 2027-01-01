package meshnode

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"fmt"
	"maps"
	"net"
	"net/netip"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/standin"
)

func survivalKey(b byte) ed25519.PrivateKey {
	return ed25519.NewKeyFromSeed(bytes.Repeat([]byte{b}, 32))
}

var homeKey, oracleKey, judgeKey, strangerKey = survivalKey(1), survivalKey(2), survivalKey(3), survivalKey(4)

func keyOf(name byte) string { return strings.Repeat(fmt.Sprintf("%02x", name), 32) }

const (
	serverKey, phoneKey, laptopKey, newKey = 0xa1, 0xa2, 0xa3, 0xa4
	serverAt, phoneAt, laptopAt, newAt     = "100.64.7.1", "100.64.7.2", "100.64.7.3", "100.64.7.4"
	thisNode                               = "node-self"
)

func signed(t *testing.T, key ed25519.PrivateKey, typ standin.Type, payload any) *standin.Envelope {
	t.Helper()
	e, err := standin.Sign(key, typ, payload)
	if err != nil {
		t.Fatal(err)
	}
	return e
}

func meshPeer(id string, key byte, at string, more ...string) control.NetmapPeer {
	return control.NetmapPeer{NodeID: id, PublicKeyHex: keyOf(key), AllowedIPs: append([]string{at + "/32"}, more...),
		Endpoints: []string{"192.0.2." + fmt.Sprint(key) + ":51820"}}
}

func lets(peer string, action acl.Action, from, to uint16) acl.CompiledFilterRule {
	return acl.CompiledFilterRule{AllowedPeerVIP: net.ParseIP(peer), Protocol: acl.ProtocolTCP,
		PortRanges: []acl.PortRange{{Start: from, End: to}}, Action: action}
}

func policyOf(rules ...acl.CompiledFilterRule) *acl.CompiledPeerPolicy {
	return &acl.CompiledPeerPolicy{NodeID: thisNode, OverlayIPv4: net.ParseIP("100.64.7.9"), InboundRules: rules,
		OutboundRules: slices.Clone(rules), Epoch: 1}
}

// darkNode is a node whose home may go dark, with what it carries and lets pass.
type darkNode struct {
	*passGateway
	t *testing.T
	// home answered this often.
	answers uint64
	asked   []standin.BeatRequest
	// oracle is what the stand-in answers, nil for nobody there.
	oracle func(standin.BeatRequest) *standin.Envelope
}

func newDarkNode(t *testing.T) *darkNode {
	g := &darkNode{passGateway: newPassGateway(t), t: t}
	g.self = keyOf(0xff)
	g.standIn.homeAnswers = func() uint64 { return g.answers }
	g.standIn.ask = func(_ context.Context, _ *control.StandIn, beat standin.BeatRequest) (*standin.Envelope, error) {
		g.applyMu.Lock()
		g.asked = append(g.asked, beat)
		g.applyMu.Unlock()
		if g.oracle == nil {
			return nil, control.ErrNotStandingIn
		}
		return g.oracle(beat), nil
	}
	return g
}

// again is the node after a restart: only what is on its disk is left.
func (g *darkNode) again() *darkNode {
	g.t.Helper()
	next := newDarkNode(g.t)
	next.path, next.wall, next.oracle = g.path, g.wall, g.oracle
	return next
}

func (g *darkNode) load(want bool) {
	g.t.Helper()
	now := time.Now()
	if g.wall != nil {
		now = g.wall()
	}
	if loaded, err := g.LoadPersisted(now); err != nil || loaded != want {
		g.t.Fatalf("loaded %v (%v), want %v", loaded, err, want)
	}
}

func homeGrant(t *testing.T, number uint64) *standin.Envelope {
	return signed(t, judgeKey, standin.TypeGrant, standin.Grant{Number: number, Kind: standin.KindHome,
		ServerKey: standin.PublicKey(homeKey), IssuedAt: time.Now().Unix()})
}

// homeDoc is home's map: a server that may be used but for port 22, a phone with https alone, and a laptop.
func homeDoc(t *testing.T, version uint64) *control.NetmapResponse {
	return &control.NetmapResponse{
		Version: version, GeneratedAtUnix: time.Now().Unix(), MaxStalenessSeconds: 86400,
		Self: control.NetmapSelf{OverlayIPv4: "100.64.7.9", MTU: 1380},
		Peers: []control.NetmapPeer{meshPeer("server", serverKey, serverAt, "192.168.7.0/24"), meshPeer("phone", phoneKey, phoneAt),
			meshPeer("laptop", laptopKey, laptopAt)},
		ACL: policyOf(lets(serverAt, acl.ActionDrop, 22, 22), lets(serverAt, acl.ActionAccept, 1, 1000),
			lets(phoneAt, acl.ActionAccept, 443, 443), lets(laptopAt, acl.ActionAccept, 80, 1000)),
		StandIn: &control.StandIn{URL: "https://standin.example", ServerKey: standin.PublicKey(oracleKey),
			JudgeKey: standin.PublicKey(judgeKey), HomeKey: standin.PublicKey(homeKey),
			Credential: "nso1_" + strings.Repeat("ab", 32), Grant: homeGrant(t, 11), BackupDays: 30},
	}
}

func homeWord(doc *control.NetmapResponse) *standin.NodeState {
	s := &standin.NodeState{NodeID: thisNode, Number: doc.Version, MadeAt: doc.GeneratedAtUnix, BackupDays: 30, ACL: doc.ACL}
	for _, p := range doc.Peers {
		s.Peers = append(s.Peers, standin.StatePeer{PublicKey: p.PublicKeyHex, Overlay: p.AllowedIPs})
	}
	return s
}

func grantNow(number uint64, kind standin.Kind) standin.Grant {
	now := time.Now().Unix()
	return standin.Grant{Number: number, Kind: kind, ServerKey: standin.PublicKey(oracleKey), IssuedAt: now, NotAfter: now + 3600}
}

func listOf(number uint64, keys ...byte) *standin.List {
	l := &standin.List{Number: number, Last: uint64(len(keys)), Entries: []standin.Entry{}, Complete: true}
	for i, k := range keys {
		l.Entries = append(l.Entries, standin.Entry{N: uint64(i) + 1, Kind: standin.EntryDevice, ID: keyOf(k), Devices: []string{keyOf(k)}, At: 1})
	}
	return l
}

func standInSays(t *testing.T, grant standin.Grant, state *standin.NodeState, list *standin.List, live ...standin.Live) func(standin.BeatRequest) *standin.Envelope {
	return func(asked standin.BeatRequest) *standin.Envelope {
		b := standin.Beat{Nonce: asked.Nonce, NodeID: asked.NodeID, At: time.Now().Unix(), Live: live,
			Grant: signed(t, judgeKey, standin.TypeGrant, grant), State: signed(t, homeKey, standin.TypeNodeState, state)}
		if list != nil {
			b.List = signed(t, oracleKey, standin.TypeList, list)
		}
		return signed(t, oracleKey, standin.TypeBeat, b)
	}
}

// hear is one beat with this answer.
func (g *darkNode) hear(answer func(standin.BeatRequest) *standin.Envelope) error {
	where := g.stored.Netmap.StandIn
	asked := standin.BeatRequest{NodeID: thisNode, Nonce: strings.Repeat("0a", 16)}
	return g.takeBeat(where, asked, answer(asked))
}

func (g *darkNode) mustHear(answer func(standin.BeatRequest) *standin.Envelope) {
	g.t.Helper()
	if err := g.hear(answer); err != nil {
		g.t.Fatal(err)
	}
}

// opens is what the node carries and lets pass: the peers it has, and of each some ports that show its rules.
func (g *darkNode) opens() string {
	names := map[string]string{keyOf(serverKey): "server " + serverAt, keyOf(phoneKey): "phone " + phoneAt,
		keyOf(laptopKey): "laptop " + laptopAt, keyOf(newKey): "new " + newAt}
	var out []string
	for _, p := range g.peers {
		name, at, _ := strings.Cut(names[p.PublicKey], " ")
		var ports []string
		for _, port := range []uint16{22, 80, 443, 2000} {
			in := g.netfilter.PortCanBeOpenedBy(net.ParseIP(at), acl.ProtocolTCP, port)
			if in != g.netfilter.CanOpenPortTo(net.ParseIP(at), acl.ProtocolTCP, port) {
				g.t.Errorf("%s: port %d is open one way alone", name, port)
			}
			if in {
				ports = append(ports, fmt.Sprint(port))
			}
		}
		for _, a := range p.AllowedIPs {
			if a != netip.PrefixFrom(netip.MustParseAddr(at), 32) {
				name += "+" + a.String()
			}
		}
		out = append(out, name+":"+strings.Join(ports, ","))
	}
	return strings.Join(out, " ")
}

func (g *darkNode) expect(when, want string) {
	g.t.Helper()
	if got := g.opens(); got != want {
		g.t.Errorf("%s: %q, want %q", when, got, want)
	}
}

const (
	allOpen      = "server+192.168.7.0/24:80,443 phone:443 laptop:80,443"
	withoutPhone = "server+192.168.7.0/24:80,443 laptop:80,443"
)

func TestAStandInCanOnlyTakeAway(t *testing.T) {
	g := newDarkNode(t)
	g.apply(t, homeDoc(t, 95))
	g.expect("home", allOpen)

	for name, c := range map[string]struct {
		change func(*control.NetmapResponse)
		want   string
	}{
		"the same":      {func(*control.NetmapResponse) {}, allOpen},
		"a new peer":    {func(d *control.NetmapResponse) { d.Peers = append(d.Peers, meshPeer("new", newKey, newAt)) }, allOpen},
		"a changed key": {func(d *control.NetmapResponse) { d.Peers[1].PublicKeyHex = keyOf(newKey) }, withoutPhone},
		"a wider rule": {func(d *control.NetmapResponse) {
			d.ACL.InboundRules = append(d.ACL.InboundRules, lets(phoneAt, acl.ActionAccept, 1, 65535))
			d.ACL.OutboundRules = d.ACL.InboundRules
		}, allOpen},
		"a removed DROP": {func(d *control.NetmapResponse) {
			d.ACL.InboundRules, d.ACL.OutboundRules = d.ACL.InboundRules[1:], d.ACL.OutboundRules[1:]
		}, allOpen},
		"a route": {func(d *control.NetmapResponse) {
			d.Peers[1].AllowedIPs = append(d.Peers[1].AllowedIPs, "10.0.0.0/8", "0.0.0.0/0")
		}, allOpen},
		"a peer gone": {func(d *control.NetmapResponse) { d.Peers = slices.Delete(d.Peers, 1, 2) }, withoutPhone},
		"another address of a peer": {func(d *control.NetmapResponse) {
			d.Peers[1].AllowedIPs = []string{newAt + "/32"}
		}, withoutPhone},
		"a narrower rule": {func(d *control.NetmapResponse) {
			d.ACL.InboundRules[3].PortRanges, d.ACL.OutboundRules[3].PortRanges = []acl.PortRange{{Start: 443, End: 443}}, []acl.PortRange{{Start: 443, End: 443}}
		}, "server+192.168.7.0/24:80,443 phone:443 laptop:443"},
		"no rules": {func(d *control.NetmapResponse) { d.ACL = nil }, "server+192.168.7.0/24: phone: laptop:"},
	} {
		t.Run(name, func(t *testing.T) {
			g := newDarkNode(t)
			g.apply(t, homeDoc(t, 95))
			newer := homeDoc(t, 100)
			c.change(newer)
			g.mustHear(standInSays(t, grantNow(12, standin.KindNetwork), homeWord(newer), nil))
			g.expect(name, c.want)
			g = g.again()
			g.load(true)
			g.expect(name+", restarted", c.want)
		})
	}
}

func TestWhatDoesNotHoldIsNotUsed(t *testing.T) {
	closed := func() *standin.NodeState { s := homeWord(homeDoc(t, 100)); s.Peers = s.Peers[:1]; return s }
	good := func() (standin.Beat, standin.Grant) {
		return standin.Beat{NodeID: thisNode, Nonce: strings.Repeat("0a", 16), At: 1}, grantNow(12, standin.KindPeople)
	}
	type parts struct {
		beatBy, grantBy, stateBy, listBy ed25519.PrivateKey
		beat                             standin.Beat
		grant                            standin.Grant
		state                            *standin.NodeState
		list                             *standin.List
	}
	for name, change := range map[string]func(*parts){
		"":                              func(*parts) {},
		"an answer signed by another":   func(p *parts) { p.beatBy = strangerKey },
		"a grant the stand-in made":     func(p *parts) { p.grantBy = oracleKey },
		"a word the stand-in made":      func(p *parts) { p.stateBy = oracleKey },
		"a word the judge made":         func(p *parts) { p.stateBy = judgeKey },
		"a list signed by another":      func(p *parts) { p.listBy = homeKey },
		"a grant for another server":    func(p *parts) { p.grant.ServerKey = standin.PublicKey(strangerKey) },
		"a grant that has ended":        func(p *parts) { p.grant.IssuedAt -= 3601; p.grant.NotAfter -= 3601 },
		"a grant longer than an hour":   func(p *parts) { p.grant.NotAfter++ },
		"a grant older than home's":     func(p *parts) { p.grant.Number, p.list.Number = 11, 11 },
		"home's own grant":              func(p *parts) { p.grant.Kind, p.grant.NotAfter = standin.KindHome, 0 },
		"an answer to another question": func(p *parts) { p.beat.Nonce = strings.Repeat("0b", 16) },
		"an answer for another node":    func(p *parts) { p.beat.NodeID = "other" },
		"a word about another node":     func(p *parts) { p.state.NodeID = "other" },
		"a list of another number":      func(p *parts) { p.list.Number = 10 },
		"a list with an unknown kind":   func(p *parts) { p.list.Entries[0].Kind = "rule" },
		"a list cut short":              func(p *parts) { p.list.Last = 2 },
		"no list with a people grant":   func(p *parts) { p.list = nil },
	} {
		t.Run(name, func(t *testing.T) {
			g := newDarkNode(t)
			g.apply(t, homeDoc(t, 95))
			p := parts{beatBy: oracleKey, grantBy: judgeKey, stateBy: homeKey, listBy: oracleKey, state: closed(), list: listOf(12, laptopKey)}
			p.beat, p.grant = good()
			change(&p)
			p.beat.Grant, p.beat.State = signed(t, p.grantBy, standin.TypeGrant, p.grant), signed(t, p.stateBy, standin.TypeNodeState, p.state)
			if p.list != nil {
				p.beat.List = signed(t, p.listBy, standin.TypeList, p.list)
			}
			err := g.hear(func(standin.BeatRequest) *standin.Envelope { return signed(t, p.beatBy, standin.TypeBeat, p.beat) })
			if name == "" {
				if err != nil {
					t.Fatal(err)
				}
				g.expect("all of it holds", "server+192.168.7.0/24:80,443")
				return
			}
			if err == nil {
				t.Error("taken")
			}
			g.expect("after it", allOpen)
			if g.standInRuns() || len(g.standIn.notes.Taken) != 0 || g.standIn.notes.State != nil {
				t.Errorf("something of it is noted: %+v", g.standIn.notes)
			}
		})
	}
}

func TestAnOlderGrantIsRefusedAlsoAfterARestart(t *testing.T) {
	g := newDarkNode(t)
	g.apply(t, homeDoc(t, 95))
	state := homeWord(g.stored.Netmap)
	old := grantNow(12, standin.KindPeople)
	g.mustHear(standInSays(t, grantNow(14, standin.KindPeople), state, listOf(14)))
	for range 2 {
		for _, grant := range []standin.Grant{old, grantNow(14, standin.KindNetwork)} {
			if err := g.hear(standInSays(t, grant, state, listOf(grant.Number, phoneKey))); err == nil {
				t.Errorf("grant %d (%s) taken", grant.Number, grant.Kind)
			}
		}
		g.expect("an old grant", allOpen)
		g = g.again()
		g.load(true)
	}
	// The same after home commanded again: a device that was away is shown what was good once.
	doc := homeDoc(t, 96)
	doc.StandIn.Grant = homeGrant(t, 15)
	g.apply(t, doc)
	g = g.again()
	g.load(true)
	if err := g.hear(standInSays(t, grantNow(15, standin.KindPeople), state, listOf(15, phoneKey))); err == nil {
		t.Error("a grant with the number that is home's was taken")
	}
	g.mustHear(standInSays(t, grantNow(16, standin.KindPeople), state, listOf(16, phoneKey)))
	g.expect("a newer one", withoutPhone)
}

func TestANetworkGrantTakesNothingAway(t *testing.T) {
	g := newDarkNode(t)
	g.apply(t, homeDoc(t, 95))
	state := homeWord(g.stored.Netmap)
	g.mustHear(standInSays(t, grantNow(12, standin.KindNetwork), state, listOf(12, phoneKey)))
	g.expect("a list under a network grant", allOpen)
	g.mustHear(standInSays(t, grantNow(12, standin.KindPeople), state, listOf(12, phoneKey)))
	g.expect("under a people grant", withoutPhone)
	// A shorter list later gives nothing back.
	g.mustHear(standInSays(t, grantNow(12, standin.KindPeople), state, listOf(12)))
	g.expect("a list that has become empty", withoutPhone)
}

// The node is behind home's last word or ahead of it, and in both cases what home closed stays closed.
func TestANodeBehindAndANodeAhead(t *testing.T) {
	behind := newDarkNode(t)
	behind.apply(t, homeDoc(t, 95))
	last := homeDoc(t, 100)
	last.Peers = last.Peers[:2]
	last.ACL = policyOf(lets(serverAt, acl.ActionAccept, 443, 443), lets(phoneAt, acl.ActionAccept, 443, 443))
	behind.mustHear(standInSays(t, grantNow(12, standin.KindNetwork), homeWord(last), nil))
	behind.expect("at 95 with home's word at 100", "server+192.168.7.0/24:443 phone:443")

	ahead := newDarkNode(t)
	old := homeDoc(t, 100)
	old.GeneratedAtUnix -= 300
	doc := homeDoc(t, 101)
	doc.Peers = append(slices.Delete(doc.Peers, 1, 2), meshPeer("new", newKey, newAt))
	doc.ACL = policyOf(lets(laptopAt, acl.ActionAccept, 443, 443), lets(newAt, acl.ActionAccept, 443, 443))
	ahead.apply(t, doc)
	ahead.mustHear(standInSays(t, grantNow(12, standin.KindPeople), homeWord(old), listOf(12, laptopKey)))
	ahead.expect("at 101 with home's word at 100", "server+192.168.7.0/24: new:443")

	// An older word of home does not take the place of a newer one.
	behind.mustHear(standInSays(t, grantNow(12, standin.KindNetwork), homeWord(old), nil))
	behind.expect("an older word later", "server+192.168.7.0/24:443 phone:443")
}

func TestNewAddressesOnlyForPeersThatAreThere(t *testing.T) {
	g := newDarkNode(t)
	doc := homeDoc(t, 95)
	doc.RelayCandidates = []control.RelayCandidate{{RelayID: "relay-1", URL: "https://relay.example", Capability: "derp-v2"}}
	g.apply(t, doc)
	g.mustHear(standInSays(t, grantNow(12, standin.KindNetwork), homeWord(doc), nil,
		standin.Live{PublicKey: keyOf(phoneKey), Endpoints: []string{"no address", "127.0.0.1:1", "100.64.7.1:51820", "0.0.0.0:7", "198.51.100.9:4000"},
			RelayHomes: []string{"relay-of-mine", "relay-1"}},
		standin.Live{PublicKey: keyOf(newKey), Endpoints: []string{"198.51.100.10:4000"}}))
	g.expect("addresses", allOpen)
	if got := g.transportDocument.Peers[1]; !slices.Equal(got.Endpoints, []string{"198.51.100.9:4000", doc.Peers[1].Endpoints[0]}) ||
		len(got.RelayHomes) != 1 || got.RelayHomes[0].RelayID != "relay-1" {
		t.Errorf("the phone is at %v and %v", got.Endpoints, got.RelayHomes)
	}
	if g.peers[1].Endpoint != "198.51.100.9:4000" {
		t.Errorf("the phone is looked for at %s", g.peers[1].Endpoint)
	}
	placed := g.placed
	g.mustHear(standInSays(t, grantNow(12, standin.KindNetwork), homeWord(doc), nil, slices.Collect(maps.Values(g.standIn.live))...))
	if g.placed != placed {
		t.Error("the same answer again changed the peers again")
	}
}

// What a stand-in took away outlives the return of home, until home has read it and its backups are younger.
func TestWhatWasTakenAwayStaysUntilHomeKnowsIt(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := newDarkNode(t)
		g.apply(t, homeDoc(t, 95))
		g.mustHear(standInSays(t, grantNow(12, standin.KindPeople), homeWord(g.stored.Netmap), listOf(12, laptopKey, phoneKey)))
		g.expect("the list", "server+192.168.7.0/24:80,443")

		version := uint64(95)
		home := func(when string, read *control.StandInRead, lifted []control.StandInEntry, want string) {
			t.Helper()
			g = g.again()
			if _, err := g.LoadPersisted(time.Now()); err != nil {
				t.Fatal(err)
			}
			version++
			doc := homeDoc(t, version)
			doc.StandIn.Grant, doc.StandIn.Read, doc.StandIn.Lifted = homeGrant(t, 13), read, lifted
			g.apply(t, doc)
			g.expect(when, want)
			g = g.again()
			g.load(true)
			g.expect(when+", restarted", want)
		}
		none := "server+192.168.7.0/24:80,443"
		home("home has not read it", nil, nil, none)
		home("home has read the first alone", &control.StandInRead{Number: 12, UpTo: 1}, []control.StandInEntry{{Number: 12, N: 2}}, none)
		home("home has read it", &control.StandInRead{Number: 12, UpTo: 2}, nil, none)
		time.Sleep(20 * time.Hour * 24)
		home("20 days later home is loaded from a backup", nil, nil, none)
		home("and reads it again", &control.StandInRead{Number: 12, UpTo: 2}, nil, none)
		time.Sleep(20 * time.Hour * 24)
		home("20 days after that", &control.StandInRead{Number: 12, UpTo: 2}, nil, none)
		home("a lifted entry of another list", &control.StandInRead{Number: 14, UpTo: 9}, []control.StandInEntry{{Number: 14, N: 2}}, none)
		home("the phone is lifted, a list later", &control.StandInRead{Number: 14, UpTo: 9}, []control.StandInEntry{{Number: 12, N: 2}}, "server+192.168.7.0/24:80,443 phone:443")
		time.Sleep(10 * time.Hour * 24)
		home("no backup is older", &control.StandInRead{Number: 12, UpTo: 2}, nil, allOpen)

		// A clock of this computer that is ahead ends nothing.
		g.mustHear(standInSays(t, grantNow(14, standin.KindPeople), homeWord(g.stored.Netmap), listOf(14, phoneKey)))
		g.wall = func() time.Time { return time.Now().Add(400 * 24 * time.Hour) }
		doc := homeDoc(t, 200)
		doc.StandIn.Grant, doc.StandIn.Read = homeGrant(t, 15), &control.StandInRead{Number: 14, UpTo: 1}
		g.apply(t, doc)
		doc = homeDoc(t, 201)
		doc.StandIn = nil // a home from before all this
		g.apply(t, doc)
		g.expect("a clock ahead, and a home that knows of no stand-in", withoutPhone)
	})
}

// Home never read one of them, because the judge lost everything before home was back. A new stand-in is the way out.
func TestWhatAReplacedStandInTookAwayEnds(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const none, withPhone = "server+192.168.7.0/24:80,443", "server+192.168.7.0/24:80,443 phone:443"
		former, next, other := standin.PublicKey(oracleKey), strings.Repeat("ab", 32), strings.Repeat("cd", 32)
		g := newDarkNode(t)
		g.apply(t, homeDoc(t, 95))
		g.mustHear(standInSays(t, grantNow(12, standin.KindPeople), homeWord(g.stored.Netmap), listOf(12, laptopKey, phoneKey)))
		version := uint64(95)
		home := func(when, want string, says func(*control.StandIn)) {
			t.Helper()
			version++
			doc := homeDoc(t, version)
			doc.StandIn.Grant = homeGrant(t, 13)
			says(doc.StandIn)
			g.apply(t, doc)
			g.expect(when, want)
			g = g.again()
			g.load(true)
			g.expect(when+", restarted", want)
		}
		home("not while its grant runs", none, func(in *control.StandIn) {
			in.ServerKey, in.Retired, in.Grant = next, []string{former}, nil
		})
		home("another one was retired", none, func(in *control.StandIn) { in.Retired = []string{other} })
		home("it was retired once, and is used again", none, func(in *control.StandIn) { in.Retired = []string{former} })
		home("home has read the first", none, func(in *control.StandIn) { in.Read = &control.StandInRead{Number: 12, UpTo: 1} })
		home("changed, and not said that it is over", none, func(in *control.StandIn) { in.ServerKey = next })
		home("home has read the first", none, func(in *control.StandIn) { in.Read = &control.StandInRead{Number: 12, UpTo: 1} })
		home("lifted under that number, by a home that does not know this stand-in", none, func(in *control.StandIn) {
			in.ServerKey, in.Read = next, &control.StandInRead{Number: 14, UpTo: 1}
			in.Lifted = []control.StandInEntry{{Number: 12, N: 1}, {Number: 12, N: 2}}
		})
		home("home has read the first", none, func(in *control.StandIn) { in.Read = &control.StandInRead{Number: 12, UpTo: 1} })
		retired := func(in *control.StandIn) { in.ServerKey, in.Retired = next, []string{other, former} }
		home("retired: what nobody read is over, and what was read stays", withPhone, retired)
		home("also later", withPhone, retired)
		home("the next one's list does not speak of it", withPhone, func(in *control.StandIn) {
			retired(in)
			in.Read = &control.StandInRead{Number: 14, UpTo: 1}
		})
		home("until it is lifted", allOpen, func(in *control.StandIn) {
			retired(in)
			in.Lifted = []control.StandInEntry{{Number: 12, N: 1}}
		})
	})
}

// Switched off, home still says what is over and what was lifted.
func TestWhatAStandInTookAwayAfterTheModeIsOff(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		former := standin.PublicKey(oracleKey)
		g := newDarkNode(t)
		g.apply(t, homeDoc(t, 95))
		g.mustHear(standInSays(t, grantNow(12, standin.KindPeople), homeWord(g.stored.Netmap), listOf(12, laptopKey, phoneKey)))
		doc := homeDoc(t, 96)
		doc.StandIn.Grant, doc.StandIn.Read = homeGrant(t, 13), &control.StandInRead{Number: 12, UpTo: 1}
		g.apply(t, doc)
		version := uint64(96)
		off := func(when, want string, over *control.StandInOver) {
			t.Helper()
			version++
			doc := homeDoc(t, version)
			doc.StandIn, doc.StandInOver = nil, over
			g.apply(t, doc)
			g.expect(when, want)
			g = g.again()
			g.load(true)
			g.expect(when+", restarted", want)
		}
		const withPhone = "server+192.168.7.0/24:80,443 phone:443"
		over := &control.StandInOver{Retired: []string{former}, BackupDays: 30}
		off("off: what nobody read is over", withPhone, over)
		off("what was read stays", withPhone, over)
		time.Sleep(31 * 24 * time.Hour)
		off("until no backup is older", allOpen, over)

		g.standIn.notes.Taken = []takenAway{{Server: former, Number: 14, N: 1, Keys: []string{keyOf(phoneKey)}, ReadAt: time.Now().Unix()}}
		off("a home that does not say so lifts nothing", "server+192.168.7.0/24:80,443 laptop:80,443", nil)
		off("lifted", allOpen, &control.StandInOver{Retired: []string{former}, Lifted: []control.StandInEntry{{Number: 14, N: 1}}, BackupDays: 30})
	})
}

// A new judge may begin below the numbers of the former one. Then one number names an entry of each of two stand-ins.
func TestTheSameNumberOfAnotherStandIn(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		former, next := standin.PublicKey(oracleKey), strings.Repeat("ab", 32)
		g := newDarkNode(t)
		g.apply(t, homeDoc(t, 95))
		g.standIn.notes.Taken = []takenAway{
			{Server: former, Number: 2, N: 1, Keys: []string{keyOf(laptopKey)}},
			{Server: next, Number: 2, N: 1, Keys: []string{keyOf(phoneKey)}},
		}
		doc := homeDoc(t, 96)
		doc.StandIn.ServerKey, doc.StandIn.Retired = next, []string{former}
		g.apply(t, doc)
		g.expect("the block of the new one stays until it is read", "server+192.168.7.0/24:80,443 laptop:80,443")
		doc = homeDoc(t, 97)
		doc.StandIn.ServerKey, doc.StandIn.Retired, doc.StandIn.Read = next, []string{former}, &control.StandInRead{Number: 2, UpTo: 1}
		g.standIn.notes.Taken = append(g.standIn.notes.Taken, takenAway{Server: former, Number: 2, N: 1, Keys: []string{keyOf(laptopKey)}})
		g.apply(t, doc)
		if taken := g.standIn.notes.Taken; len(taken) != 1 || taken[0].Server != next || taken[0].ReadAt == 0 {
			t.Errorf("a device that was off holds %+v", taken)
		}
	})
}

func TestNotesNoOneCanReadKeepTheNodeClosed(t *testing.T) {
	for name, content := range map[string]string{"cut": `{"format":1,"taken":[{`, "of a later version": `{"format":2}`} {
		g := newDarkNode(t)
		g.apply(t, homeDoc(t, 95))
		g.mustHear(standInSays(t, grantNow(12, standin.KindPeople), homeWord(g.stored.Netmap), listOf(12, phoneKey)))
		if err := os.WriteFile(standInPathFor(g.path), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		for range 2 {
			g = g.again()
			if loaded, err := g.LoadPersisted(time.Now()); loaded || err == nil || len(g.peers) != 0 {
				t.Errorf("%s: the stored map is in force without the notes", name)
			}
			g.tendStandIn(t.Context())
		}
		g.apply(t, homeDoc(t, 96))
		g = g.again()
		g.load(true)
	}
}

// While a grant runs home can still close, at once, and opens nothing. When it is over home counts alone.
func TestAMapOfHomeWhileAStandInStandsIn(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		half := func(version uint64) *control.NetmapResponse {
			doc := homeDoc(t, version)
			doc.Peers = append(slices.Delete(doc.Peers, 2, 3), meshPeer("new", newKey, newAt))
			doc.ACL = policyOf(lets(serverAt, acl.ActionAccept, 1, 2000), lets(phoneAt, acl.ActionAccept, 1, 2000), lets(newAt, acl.ActionAccept, 1, 2000))
			return doc
		}
		const narrow, whole = "server+192.168.7.0/24:80,443 phone:443", "server+192.168.7.0/24:22,80,443,2000 phone:22,80,443,2000 new:22,80,443,2000"
		start := func(restart bool) *darkNode {
			g := newDarkNode(t)
			g.apply(t, homeDoc(t, 95))
			g.mustHear(standInSays(t, grantNow(12, standin.KindNetwork), homeWord(g.stored.Netmap), nil))
			time.Sleep(time.Minute) // home's word is older than its map now
			g.apply(t, half(97))
			g.expect("home's map with a grant running", narrow)
			if g.Version() != 97 {
				t.Errorf("the node says it holds version %d, and would be sent the same map at every heartbeat", g.Version())
			}
			g.ApplyRevocations([]string{keyOf(phoneKey)}, 97)
			g.expect("home revokes the phone", "server+192.168.7.0/24:80,443")
			g.apply(t, half(98)) // no word of the revocation any more
			g.expect("a revocation is not taken back meanwhile", "server+192.168.7.0/24:80,443")
			if restart {
				g = g.again()
				g.load(true)
				g.expect("restarted", "server+192.168.7.0/24:80,443")
			}
			return g
		}

		g := start(false)
		time.Sleep(58 * time.Minute)
		g.tendStandIn(t.Context())
		g.expect("before the end", "server+192.168.7.0/24:80,443")
		time.Sleep(time.Minute)
		g.tendStandIn(t.Context())
		g.expect("the grant has ended and nobody released it", whole)
		g = g.again()
		g.load(true)
		g.expect("restarted after the end", whole)

		// After a restart only a newer map takes a revocation back, as without a stand-in.
		g = start(true)
		time.Sleep(2 * time.Hour)
		g = g.again()
		g.load(true)
		g.expect("the grant ended while the node was off", strings.Replace(whole, " phone:22,80,443,2000", "", 1))
		g.apply(t, half(99))
		g.expect("the next map", whole)

		g = start(true)
		doc := half(99)
		doc.StandIn.Grant = signed(t, oracleKey, standin.TypeGrant, standin.Grant{Number: 13, Kind: standin.KindHome,
			ServerKey: standin.PublicKey(homeKey), IssuedAt: time.Now().Unix()})
		g.apply(t, doc)
		g.expect("a return the judge did not sign", "server+192.168.7.0/24:80,443")
		doc = half(99)
		doc.StandIn.Grant = signed(t, judgeKey, standin.TypeGrant, grantNow(13, standin.KindNetwork))
		g.apply(t, doc)
		g.expect("a grant that is not home's", "server+192.168.7.0/24:80,443")
		doc = half(100)
		doc.StandIn.JudgeKey, doc.StandIn.Grant = standin.PublicKey(strangerKey), signed(t, strangerKey, standin.TypeGrant,
			standin.Grant{Number: 13, Kind: standin.KindHome, ServerKey: standin.PublicKey(homeKey), IssuedAt: time.Now().Unix()})
		g.apply(t, doc)
		g.expect("another judge meanwhile", "server+192.168.7.0/24:80,443")
		doc = half(101)
		doc.StandIn.Grant = homeGrant(t, 13)
		g.apply(t, doc)
		g.expect("home commands again", whole)
	})
}

// A rule that home takes back meanwhile is gone at once.
func TestANarrowerMapOfHomeWhileAStandInStandsIn(t *testing.T) {
	g := newDarkNode(t)
	g.apply(t, homeDoc(t, 95))
	g.mustHear(standInSays(t, grantNow(12, standin.KindNetwork), homeWord(g.stored.Netmap), nil))
	doc := homeDoc(t, 96)
	doc.ACL = policyOf(lets(phoneAt, acl.ActionAccept, 443, 443))
	g.apply(t, doc)
	g.expect("home lets less in", "server+192.168.7.0/24: phone:443 laptop:")
}

// A start that reaches home while a grant runs has the map of before on its disk, and that is what is narrowed.
func TestAStartWithHomeWhileAStandInStandsIn(t *testing.T) {
	g := newDarkNode(t)
	g.apply(t, homeDoc(t, 95))
	g.mustHear(standInSays(t, grantNow(12, standin.KindPeople), homeWord(g.stored.Netmap), listOf(12, phoneKey)))
	g = g.again()
	stored, err := readPersistedNetmap(g.path)
	if err != nil {
		t.Fatal(err)
	}
	if err := g.resumeStandIn(stored); err != nil {
		t.Fatal(err)
	}
	doc := homeDoc(t, 97)
	doc.Peers = append(doc.Peers, meshPeer("new", newKey, newAt))
	g.apply(t, doc)
	g.expect("a start with home", withoutPhone)
}

// Home's last word after its end holds until home speaks: what it closed at 97 is not open again at 95.
func TestTheEndOfAGrantOpensNothingWithoutHome(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := newDarkNode(t)
		g.apply(t, homeDoc(t, 95))
		last := homeDoc(t, 100)
		last.Peers = slices.Delete(last.Peers, 1, 2)
		g.mustHear(standInSays(t, grantNow(12, standin.KindNetwork), homeWord(last), nil))
		time.Sleep(2 * time.Hour)
		g.tendStandIn(t.Context())
		if g.standInRuns() {
			t.Fatal("the grant has no end")
		}
		g.expect("after the end", withoutPhone)
		g = g.again()
		g.load(true)
		g.expect("after the end, restarted", withoutPhone)
		g.apply(t, homeDoc(t, 101))
		g.expect("home has spoken", allOpen)
	})
}

func TestAClockTurnedBackBringsNoGrantBack(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := newDarkNode(t)
		g.apply(t, homeDoc(t, 95))
		grant, state := grantNow(12, standin.KindPeople), homeWord(g.stored.Netmap)
		g.mustHear(standInSays(t, grant, state, listOf(12)))
		real := time.Now
		time.Sleep(50 * time.Minute)
		g.tendStandIn(t.Context())
		g.wall = func() time.Time { return real().Add(-50 * time.Minute) }
		time.Sleep(11 * time.Minute)
		g.tendStandIn(t.Context())
		if g.standInRuns() {
			t.Error("the hour went on after the clock was turned back")
		}
		if err := g.hear(standInSays(t, grant, state, listOf(12, phoneKey))); err == nil {
			t.Error("a grant that had ended was taken again")
		}
		g = g.again()
		g.load(true)
		if g.standInRuns() {
			t.Error("a restart with the clock turned back brought the grant back")
		}
		if err := g.hear(standInSays(t, grant, state, listOf(12, phoneKey))); err == nil {
			t.Error("a grant that had ended was taken after a restart")
		}
		g.expect("all of it", allOpen)

		// A clock that was far ahead for a while does not end the grants to come.
		g.wall = func() time.Time { return real().Add(1000 * time.Hour) }
		g.tendStandIn(t.Context())
		g.wall = nil
		g.mustHear(standInSays(t, grantNow(14, standin.KindPeople), state, listOf(14, phoneKey)))
		g.expect("a new grant", withoutPhone)
	})
}

// A stand-in with a running grant keeps the map alive, however old home's word in its answer is, and never beyond seven days
// without home. Without a grant the ordinary day counts.
func TestHowLongAStandInKeepsTheMapAlive(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := newDarkNode(t)
		g.apply(t, homeDoc(t, 95))
		time.Sleep(20 * time.Hour)
		state := func(age time.Duration) *standin.NodeState {
			s := homeWord(homeDoc(t, 95))
			s.MadeAt = time.Now().Add(-age).Unix()
			return s
		}
		g.mustHear(standInSays(t, grantNow(12, standin.KindNetwork), state(time.Hour), nil))
		time.Sleep(22 * time.Hour)
		if g.EnforceStaleness(time.Now()) {
			t.Error("closed 22 hours after the grant")
		}
		g = g.again()
		g.load(true)
		time.Sleep(3 * time.Hour)
		if !g.EnforceStaleness(time.Now()) || len(g.peers) != 0 {
			t.Error("still open 25 hours after the last grant")
		}
		g.mustHear(standInSays(t, grantNow(12, standin.KindNetwork), state(45*time.Hour), nil))
		g.expect("home's word is two days old, the grant is new", allOpen)
		time.Sleep(25 * time.Hour)
		g.EnforceStaleness(time.Now())

		// A computer that was off for days, and starts while home is dark.
		g = g.again()
		g.load(false)
		if len(g.peers) != 0 {
			t.Fatal("a map that is too old is in force")
		}
		g.mustHear(standInSays(t, grantNow(12, standin.KindNetwork), state(time.Hour), nil))
		g.expect("home's word is an hour old", allOpen)
		g = g.again()
		g.load(true)
		g.expect("restarted", allOpen)

		// Seven days after home itself.
		time.Sleep(7*24*time.Hour - 71*time.Hour)
		g.mustHear(standInSays(t, grantNow(12, standin.KindNetwork), state(time.Minute), nil))
		g.EnforceStaleness(time.Now())
		g.expect("nearly seven days", allOpen)
		time.Sleep(2 * time.Hour)
		g.EnforceStaleness(time.Now())
		if len(g.peers) != 0 {
			t.Error("open for more than seven days without home")
		}
		if err := g.hear(standInSays(t, grantNow(12, standin.KindNetwork), state(time.Minute), nil)); err == nil {
			t.Error("a fresh word keeps the map alive for good")
		}
		g = g.again()
		g.load(false)
	})
}

// A gateway answers a phone with the WireGuard app wherever it calls from, and never looks for it.
func TestAProfileDeviceGetsNoAddress(t *testing.T) {
	doc := homeDoc(t, 95)
	doc.Peers[1].Profile, doc.Peers[1].Endpoints = true, nil
	live := map[string]standin.Live{keyOf(phoneKey): {Endpoints: []string{"198.51.100.9:4000"}}}
	if got := withAddresses(doc, live).Peers[1].Endpoints; len(got) != 0 {
		t.Errorf("%v", got)
	}
}

func TestAnExcludedNodeIsNotBroughtBackByAStandIn(t *testing.T) {
	g := newDarkNode(t)
	g.apply(t, homeDoc(t, 95))
	where, state := g.stored.Netmap.StandIn, homeWord(g.stored.Netmap)
	g.Exclude()
	asked := standin.BeatRequest{NodeID: thisNode, Nonce: strings.Repeat("0a", 16)}
	if err := g.takeBeat(where, asked, standInSays(t, grantNow(12, standin.KindNetwork), state, nil)(asked)); err == nil || len(g.peers) != 0 {
		t.Errorf("%d peers, %v", len(g.peers), err)
	}
}

func TestANodeThatIsTakenAwayItselfCarriesNobody(t *testing.T) {
	g := newDarkNode(t)
	g.apply(t, homeDoc(t, 95))
	g.mustHear(standInSays(t, grantNow(12, standin.KindPeople), homeWord(g.stored.Netmap), listOf(12, 0xff)))
	if len(g.peers) != 0 || g.lanAdmits(netip.MustParseAddr(serverAt), 80) {
		t.Error("a node that was taken away goes on")
	}
}

// The stand-in is asked when home has been silent for three minutes, and as long as a grant runs. Otherwise never.
func TestWhenTheStandInIsAsked(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, stop := context.WithCancel(t.Context())
		defer func() { stop(); time.Sleep(time.Minute) }()
		g := newDarkNode(t)
		g.apply(t, homeDoc(t, 95))
		go g.WatchStaleness(ctx, stalenessCheckInterval)
		var up atomic.Bool
		up.Store(true)
		go func() {
			for ctx.Err() == nil {
				if up.Load() {
					g.applyMu.Lock()
					g.answers++
					g.applyMu.Unlock()
				}
				time.Sleep(15 * time.Second)
			}
		}()
		pass := func(d time.Duration) int {
			g.applyMu.Lock()
			before := len(g.asked)
			g.applyMu.Unlock()
			time.Sleep(d)
			synctest.Wait()
			g.applyMu.Lock()
			defer g.applyMu.Unlock()
			return len(g.asked) - before
		}
		placed := g.placed
		if n := pass(6 * time.Hour); n != 0 || g.placed != placed {
			t.Errorf("asked %d times while home answered", n)
		}
		if _, err := os.Stat(standInPathFor(g.path)); err != nil {
			t.Error("home's own grant is not noted")
		}
		up.Store(false)
		if n := pass(2*time.Minute + 30*time.Second); n != 0 {
			t.Errorf("asked %d times within three minutes", n)
		}
		if n := pass(10 * time.Minute); n < 9 || n > 11 {
			t.Errorf("asked %d times in ten minutes", n)
		}
		up.Store(true)
		pass(20 * time.Second)
		if n := pass(10 * time.Minute); n != 0 {
			t.Errorf("asked %d times after home was back", n)
		}
		up.Store(false)
		word := homeWord(homeDoc(t, 95))
		g.oracle = func(b standin.BeatRequest) *standin.Envelope {
			return standInSays(t, grantNow(12, standin.KindNetwork), word, nil)(b)
		}
		pass(5 * time.Minute)
		up.Store(true) // half a line
		if n := pass(10 * time.Minute); n < 9 {
			t.Errorf("asked %d times in ten minutes while a grant runs", n)
		}
		doc := homeDoc(t, 96)
		doc.StandIn.Grant = homeGrant(t, 13)
		g.apply(t, doc)
		pass(time.Minute)
		if n := pass(10 * time.Minute); n != 0 {
			t.Errorf("asked %d times after home commanded again", n)
		}
	})
}

// A node of a home without a stand-in has no file for it, asks nobody, and stores what it always stored.
func TestWithoutAStandInNothingIsDifferent(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, stop := context.WithCancel(t.Context())
		defer stop()
		g := newDarkNode(t)
		doc := homeDoc(t, 95)
		doc.StandIn = nil
		g.apply(t, doc)
		if g.transportDocument != doc {
			t.Error("the document in force is a copy")
		}
		go g.WatchStaleness(ctx, stalenessCheckInterval)
		time.Sleep(time.Hour)
		synctest.Wait()
		if _, err := os.Stat(standInPathFor(g.path)); !os.IsNotExist(err) || len(g.asked) != 0 || g.placed != 1 {
			t.Errorf("a file (%v), %d questions, %d changes", err, len(g.asked), g.placed)
		}
		raw, _ := os.ReadFile(g.path)
		var fields map[string]any
		if err := json.Unmarshal(raw, &fields); err != nil || fields["later"] != nil {
			t.Errorf("the stored map has changed: %v %v", fields["later"], err)
		}
	})
}
