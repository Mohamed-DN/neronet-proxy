package meshnode

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
	"github.com/sovereign/proxy/v4/pkg/standin"
)

const behindAt = "100.64.7.5"

// behindDoc has a phone behind the server, which is no peer of this node, everywhere such a phone can be named.
func behindDoc(t *testing.T, version uint64) *control.NetmapResponse {
	doc := homeDoc(t, version)
	doc.Peers[0].AllowedIPs = append(doc.Peers[0].AllowedIPs, behindAt+"/32")
	doc.ACL.InboundRules = append(doc.ACL.InboundRules, lets(behindAt, acl.ActionDrop, 22, 22), lets(behindAt, acl.ActionAccept, 1, 1000))
	doc.ACL.OutboundRules = slices.Clone(doc.ACL.InboundRules)
	doc.Identities = []control.NetmapIdentity{{NodeID: "behind", PublicKeyHex: keyOf(newKey), Addresses: []string{behindAt}, Via: "server", PersonID: "ada"},
		{NodeID: "laptop", PublicKeyHex: keyOf(laptopKey), Addresses: []string{laptopAt}, PersonID: "bob"}}
	doc.ExitClients = []control.ExitClient{{NodeID: "behind", AllowedIPs: []string{behindAt + "/32"}}, {NodeID: "laptop", AllowedIPs: []string{laptopAt + "/32"}}}
	doc.Self.LANNetworks = []control.LANNetwork{{Network: "192.168.7.0/24", Mapped: "100.112.7.0/24", Clients: []control.LANClient{
		{NodeID: "behind", Addresses: []string{behindAt}}, {NodeID: "laptop", Addresses: []string{laptopAt}}}}}
	doc.Self.SharedScreen = &control.SharedScreen{People: []control.ScreenGuest{{ID: "ada"}, {ID: "bob"}}, Devices: []control.ScreenGuest{{ID: "behind"}, {ID: "laptop"}}}
	return doc
}

func (g *darkNode) namesBehind(t *testing.T, want bool) {
	t.Helper()
	doc := g.transportDocument
	screen := doc.Self.SharedScreen
	places := map[string]bool{
		"peers":      slices.Contains(doc.Peers[0].AllowedIPs, behindAt+"/32"),
		"rules":      g.netfilter.PortCanBeOpenedBy(net.ParseIP(behindAt), acl.ProtocolTCP, 80),
		"identities": slices.ContainsFunc(doc.Identities, func(i control.NetmapIdentity) bool { return i.NodeID == "behind" }),
		"exit":       slices.ContainsFunc(doc.ExitClients, func(c control.ExitClient) bool { return c.NodeID == "behind" }),
		"home":       slices.ContainsFunc(doc.Self.LANNetworks[0].Clients, func(c control.LANClient) bool { return c.NodeID == "behind" }),
	}
	places["screen"] = slices.ContainsFunc(screen.Devices, func(s control.ScreenGuest) bool { return s.ID == "behind" })
	for place, got := range places {
		if got != want {
			t.Errorf("the phone behind the server is in the %s: %v, want %v", place, got, want)
		}
	}
	if len(doc.Identities) == 0 || len(doc.ExitClients) == 0 || len(doc.Self.LANNetworks[0].Clients) == 0 || !slices.ContainsFunc(screen.People, func(s control.ScreenGuest) bool { return s.ID == "bob" }) {
		t.Error("the laptop is gone too")
	}
}

func TestADeviceBehindAnotherIsTakenAwayEverywhere(t *testing.T) {
	g := newDarkNode(t)
	doc := behindDoc(t, 95)
	g.apply(t, doc)
	g.namesBehind(t, true)
	list := &standin.List{Number: 12, Last: 1, Complete: true, Entries: []standin.Entry{{N: 1, Kind: standin.EntryPerson, ID: "ada", Devices: []string{keyOf(newKey)}}}}
	g.mustHear(standInSays(t, grantNow(12, standin.KindPeople), homeWord(doc), list))
	g.namesBehind(t, false)
	if slices.ContainsFunc(g.transportDocument.Self.SharedScreen.People, func(s control.ScreenGuest) bool { return s.ID == "ada" }) {
		t.Error("the person may still ask for the screen")
	}
	if !slices.ContainsFunc(g.transportDocument.ACL.InboundRules, func(r acl.CompiledFilterRule) bool {
		return r.Action == acl.ActionDrop && r.AllowedPeerVIP.Equal(net.ParseIP(behindAt))
	}) {
		t.Error("a refusal went with the device")
	}

	// The same from home's word alone: it was closed there at 97.
	g = newDarkNode(t)
	g.apply(t, doc)
	word := homeWord(homeDoc(t, 100))
	g.mustHear(standInSays(t, grantNow(12, standin.KindNetwork), word, nil))
	g.namesBehind(t, false)
}

// An id is kept when a device gets a new key. Its old key was closed, not the new one.
func TestANewKeyUnderTheOldIDIsNotClosed(t *testing.T) {
	doc := homeDoc(t, 1)
	doc.Peers[1].NodeID = nodeIDOf(keyOf(laptopKey))
	doc.Peers = doc.Peers[:2]
	if out := without(doc, closing{keys: map[string]bool{keyOf(laptopKey): true}}); len(out.Peers) != 2 {
		t.Errorf("%d peers are left", len(out.Peers))
	}
}

// What a gateway does for the devices it serves is narrowed too: by a later map, and by home's word where that speaks of it.
func TestTheRulesOfADeviceBehindThisNode(t *testing.T) {
	doc := homeDoc(t, 95)
	doc.Peers[1].Profile, doc.Peers[1].PresharedKeyHex = true, keyOf(0x77)
	doc.Peers[1].ACL = policyOf(lets(serverAt, acl.ActionAccept, 1, 1000))
	doc.Peers[1].Exit = &control.NetmapExit{Via: "self", NodeID: "x"}
	word := homeWord(doc)
	word.Number, word.Peers[1].ACL = 100, policyOf(lets(serverAt, acl.ActionAccept, 443, 2000))
	got := narrowedByState(doc, word).Peers[1].ACL.InboundRules
	if len(got) != 1 || got[0].PortRanges[0] != (acl.PortRange{Start: 443, End: 1000}) {
		t.Errorf("by home's word: %+v", got)
	}
	word.Peers[1].ACL = nil
	if got := narrowedByState(doc, word).Peers[1].ACL.InboundRules; len(got) != 1 {
		t.Errorf("home's word does not speak of it: %+v", got)
	}
	later := homeDoc(t, 97)
	later.Peers[1] = doc.Peers[1]
	later.Peers[1].ACL, later.Peers[1].Exit = policyOf(), nil
	if p := narrowed(doc, later).Peers[1]; len(p.ACL.InboundRules) != 0 || p.Exit != nil {
		t.Errorf("by a later map: %+v", p)
	}
	later.Peers[1].PresharedKeyHex = keyOf(0x78)
	if got := narrowed(doc, later); len(got.Peers) != 2 {
		t.Error("a device with another shared key was kept with the old one")
	}
}

func TestALaterMapOnlyNarrowsWhatIsSetHere(t *testing.T) {
	a := control.NetmapSelf{
		RouterPort: true, Awg: &control.AwgConfig{}, Vless: &control.VlessConfig{}, NameFilter: &control.NameFilter{Resolver: "192.168.7.2:53"},
		SplitDNS:  &control.SplitDNS{Domains: []string{"home.example"}, Resolver: "192.168.7.2:53"},
		LANShares: []control.LANShare{{Port: 1, Host: "192.168.7.5", HostPort: 80}, {Port: 2, Host: "192.168.7.6", HostPort: 80}},
		LANAccess: []control.LANAccess{{Mapped: "100.112.7.0/24"}, {Mapped: "100.112.2.0/24"}},
		DoorPages: []control.DoorPage{{ID: "p", Address: "127.0.0.1:1"}, {ID: "q"}}, DoorLinks: []control.DoorLink{{ID: "l"}, {ID: "m"}},
		DoorEntrances: []string{"100.64.7.1"}, EntrancePages: []control.EntrancePage{{Name: "p"}, {Name: "q"}},
		SharedScreen: &control.SharedScreen{People: []control.ScreenGuest{{ID: "u"}, {ID: "v"}}},
		LANNetworks: []control.LANNetwork{{Network: "192.168.7.0/24", Mapped: "100.112.7.0/24", Clients: []control.LANClient{{NodeID: "x"}, {NodeID: "y"}}},
			{Network: "192.168.2.0/24", Mapped: "100.112.2.0/24"}},
	}
	b := control.NetmapSelf{
		LANShares:     []control.LANShare{{Port: 1, Host: "192.168.7.5", HostPort: 80}, {Port: 2, Host: "192.168.7.6", HostPort: 22}, {Port: 3}},
		LANAccess:     []control.LANAccess{{Mapped: "100.112.7.0/24"}, {Mapped: "100.112.3.0/24"}},
		DoorPages:     []control.DoorPage{{ID: "p", Address: "127.0.0.1:2"}, {ID: "q"}, {ID: "r"}},
		DoorLinks:     []control.DoorLink{{ID: "m"}, {ID: "n"}},
		DoorEntrances: []string{"100.64.7.2"}, EntrancePages: []control.EntrancePage{{Name: "q"}, {Name: "r"}},
		SharedScreen: &control.SharedScreen{People: []control.ScreenGuest{{ID: "v"}, {ID: "w"}}},
		LANNetworks:  []control.LANNetwork{{Network: "192.168.7.0/24", Mapped: "100.112.7.0/24", Clients: []control.LANClient{{NodeID: "y"}, {NodeID: "z"}}}},
	}
	want := control.NetmapSelf{NameFilter: a.NameFilter, SplitDNS: a.SplitDNS, LANShares: a.LANShares[:1], LANAccess: a.LANAccess[:1], DoorPages: a.DoorPages[1:],
		DoorLinks: a.DoorLinks[1:], DoorEntrances: []string{"100.64.7.1", "100.64.7.2"}, EntrancePages: a.EntrancePages[1:],
		SharedScreen: &control.SharedScreen{People: []control.ScreenGuest{{ID: "v"}}},
		LANNetworks:  []control.LANNetwork{{Network: "192.168.7.0/24", Mapped: "100.112.7.0/24", Clients: []control.LANClient{{NodeID: "y"}}}}}
	was, _ := json.Marshal(a)
	if got := narrowedSelf(a, b); !reflect.DeepEqual(got, want) {
		x, _ := json.MarshalIndent(got, "", " ")
		t.Errorf("%s", x)
	}
	if is, _ := json.Marshal(a); string(is) != string(was) {
		t.Error("the document it was given has changed")
	}
	if got := narrowedSelf(a, control.NetmapSelf{}); got.SharedScreen != nil || len(got.LANNetworks) != 0 {
		t.Error("what a later map does not have is still open")
	}
}

// An end that only home's word has comes without another word from anybody.
func TestAnEndInHomesWordComesByItself(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := newDarkNode(t)
		g.apply(t, homeDoc(t, 95))
		word := homeWord(homeDoc(t, 100))
		word.ACL.InboundRules[2].Until = time.Now().Add(30 * time.Minute).UTC().Format(time.RFC3339)
		word.ACL.OutboundRules[2].Until = word.ACL.InboundRules[2].Until
		g.mustHear(standInSays(t, grantNow(12, standin.KindNetwork), word, nil))
		g.expect("before", allOpen)
		time.Sleep(31 * time.Minute)
		g.EnforceEnds()
		g.expect("after", "server+192.168.7.0/24:80,443 phone: laptop:80,443")
	})
}

// The whole way, with a real node and a real server for each side: home is down when the node starts, a stand-in answers,
// and home comes back.
func TestANodeStartedInTheDarkAsksTheStandIn(t *testing.T) {
	s := newMeshServer(t)
	s.excluded.Store(isDown)
	var node string
	var asked atomic.Int32
	word := &standin.NodeState{MadeAt: time.Now().Unix() - 60, Number: 4}
	oracle := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		if strings.Contains(string(raw)+fmt.Sprint(r.Header), "nnt1_") {
			t.Error("the stand-in was shown the credential for home")
		}
		var beat standin.BeatRequest
		if err := json.Unmarshal(raw, &beat); err != nil || beat.Check() != nil || beat.NodeID != node {
			t.Errorf("a beat %s", raw)
		}
		asked.Add(1)
		_ = json.NewEncoder(w).Encode(standInSays(t, grantNow(12, standin.KindNetwork), word, nil)(beat))
	}))
	defer oracle.Close()

	dir := t.TempDir()
	old := time.Now().Add(-time.Hour)
	doc := homeDoc(t, 4)
	doc.GeneratedAtUnix, doc.StandIn.URL = old.Unix(), oracle.URL
	doc.Self.OverlayIPv4 = "100.64.0.2"
	doc.Peers = append(doc.Peers, meshPeer("n2", newKey, "100.64.0.3"))
	doc.Peers[3].PublicKeyHex = s.peer
	storeDocument(t, dir, persistedNetmap{FetchedAtUnix: old.Unix(), Netmap: doc})
	node = doc.ACL.NodeID
	word.NodeID, word.ACL, word.Peers = node, doc.ACL, homeWord(doc).Peers[2:]

	params := Params{ControlURL: s.URL, IdentityPath: filepath.Join(dir, "node.key"),
		DataplaneMode: string(dataplane.ModeNetstack), beatEvery: 20 * time.Millisecond, startOver: func(*registered) {}}
	h, err := Start(t.Context(), params)
	if err != nil {
		t.Fatal(err)
	}
	m := h.netmaps.get()
	if n := peerCount(t, m.dev); n != 4 {
		t.Errorf("%d peers on the stored map", n)
	}
	for end := time.Now().Add(20 * time.Second); peerCount(t, m.dev) != 2; time.Sleep(50 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("%d peers after %d answers of the stand-in, want 2", peerCount(t, m.dev), asked.Load())
		}
	}
	h.Stop()

	// It starts again with home there, and home's map does not take the place of the one before while the grant runs.
	s.excluded.Store(0)
	if h, err = Start(t.Context(), params); err != nil {
		t.Fatal(err)
	}
	defer h.Stop()
	m = h.netmaps.get()
	if stored := storedDocument(t, dir); stored.Netmap.Version != 4 || stored.Later == nil || stored.Later.Version != 5 {
		t.Errorf("stored: %d and %+v", stored.Netmap.Version, stored.Later)
	}
	if n := peerCount(t, m.dev); m.Version() != 5 || n != 1 {
		t.Errorf("version %d with %d peers, want 5 with the one that all three know", m.Version(), n)
	}
}
