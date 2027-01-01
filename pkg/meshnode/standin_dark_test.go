package meshnode

import (
	"net"
	"net/netip"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
	"github.com/sovereign/proxy/v4/pkg/standin"
)

// whom is the stand-in that the node would ask next, "" for none.
func (g *darkNode) whom() control.StandIn {
	g.applyMu.Lock()
	defer g.applyMu.Unlock()
	g.standIn.askedAt = time.Time{}
	where, _, due := g.standInDue()
	if !due {
		return control.StandIn{}
	}
	return *where
}

// What home says about the stand-in while a grant runs changes nothing in the node, and all of it counts afterwards.
func TestHomesWordAboutTheStandInWaitsForTheEndOfTheGrant(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		before := homeDoc(t, 95)
		changed := func(version uint64, grant *standin.Envelope) *control.NetmapResponse {
			doc := homeDoc(t, version)
			doc.StandIn = &control.StandIn{URL: "https://other.example", ServerKey: standin.PublicKey(strangerKey), JudgeKey: standin.PublicKey(strangerKey),
				HomeKey: standin.PublicKey(strangerKey), Credential: "nso1_" + strings.Repeat("cd", 32), Grant: grant, BackupDays: 1,
				Retired: []string{before.StandIn.ServerKey},
				Read:    &control.StandInRead{Number: 12, UpTo: 1}, Lifted: []control.StandInEntry{{Number: 12, N: 1}}}
			return doc
		}
		byStranger := func(number uint64) *standin.Envelope {
			return signed(t, strangerKey, standin.TypeGrant, standin.Grant{Number: number, Kind: standin.KindHome,
				ServerKey: standin.PublicKey(strangerKey), IssuedAt: time.Now().Unix()})
		}
		start := func() *darkNode {
			g := newDarkNode(t)
			g.apply(t, before)
			state := homeWord(before)
			g.mustHear(standInSays(t, grantNow(12, standin.KindPeople), state, listOf(12, phoneKey)))
			g.apply(t, changed(96, byStranger(50)))
			for _, when := range []string{"during the grant", "after a restart"} {
				g.expect(when, withoutPhone)
				if got := g.whom(); got.URL != before.StandIn.URL || got.Credential != before.StandIn.Credential || got.JudgeKey != before.StandIn.JudgeKey ||
					got.ServerKey != before.StandIn.ServerKey || got.HomeKey != before.StandIn.HomeKey {
					t.Errorf("%s: asks %+v", when, got)
				}
				if n := g.standIn.notes; len(n.Taken) != 1 || n.Taken[0].ReadAt != 0 || n.HomeNumber != 11 {
					t.Errorf("%s: the notes are %+v", when, n)
				}
				g.mustHear(standInSays(t, grantNow(12, standin.KindPeople), state, listOf(12, phoneKey)))
				g = g.again()
				g.load(true)
			}
			return g
		}
		counts := func(g *darkNode, when string) {
			t.Helper()
			g.expect(when, allOpen)
			if got := g.stored.Netmap.StandIn.URL; got != "https://other.example" {
				t.Errorf("%s: knows %s", when, got)
			}
			if n := g.standIn.notes; n.JudgeKey != standin.PublicKey(strangerKey) || n.HomeNumber != 50 || len(n.Taken) != 0 {
				t.Errorf("%s: the notes are %+v", when, n)
			}
			g = g.again()
			g.load(true)
			g.expect(when+", restarted", allOpen)
		}

		g := start()
		time.Sleep(time.Hour)
		g.tendStandIn(t.Context())
		counts(g, "the grant has ended")

		g = start()
		time.Sleep(time.Hour)
		g = g.again()
		g.load(true)
		counts(g, "it ended while the node was off")

		g = start()
		time.Sleep(25 * time.Hour)
		g.EnforceStaleness(time.Now())
		g.tendStandIn(t.Context())
		if len(g.peers) != 0 || len(g.standIn.notes.Taken) != 0 || g.stored.Netmap.StandIn.URL != "https://other.example" {
			t.Error("a node that had closed did not take home's word at the end")
		}

		g = start()
		g.apply(t, changed(97, homeGrant(t, 13)))
		if g.standInRuns() || len(g.standIn.notes.Taken) != 0 {
			t.Error("home commands again by the judge that the node knows, and it does not count")
		}
		g.expect("home commands again", allOpen)
	})
}

// Without a map on the disk there is only the judge in the notes to tell which grant counts.
func TestAnotherJudgeDoesNotEndAGrantWithoutAStoredMap(t *testing.T) {
	g := newDarkNode(t)
	g.apply(t, homeDoc(t, 95))
	g.mustHear(standInSays(t, grantNow(12, standin.KindPeople), homeWord(g.stored.Netmap), listOf(12, phoneKey)))
	g.Exclude()
	doc := homeDoc(t, 96)
	doc.StandIn.JudgeKey, doc.StandIn.Grant = standin.PublicKey(strangerKey), nil
	g.apply(t, doc)
	if !g.standInRuns() {
		t.Error("the grant is over because home names another judge")
	}
	g.expect("let in again", withoutPhone)
	answer := func(asked standin.BeatRequest) *standin.Envelope {
		grant := signed(t, strangerKey, standin.TypeGrant, grantNow(60, standin.KindNetwork))
		return signed(t, oracleKey, standin.TypeBeat, standin.Beat{Nonce: asked.Nonce, NodeID: asked.NodeID, At: time.Now().Unix(), Live: []standin.Live{},
			Grant: grant, State: signed(t, homeKey, standin.TypeNodeState, homeWord(doc))})
	}
	if err := g.hear(answer); err == nil {
		t.Error("a grant of the other judge counts already")
	}
}

// The exit of this device is taken away: its internet traffic has no way then, and not another one.
func TestAnExitThatIsTakenAwayLeavesNoWay(t *testing.T) {
	outside := dataplane.Packet{Src: netip.MustParseAddr("100.64.7.9"), Dst: netip.MustParseAddr("203.0.113.5"), Protocol: dataplane.ProtoTCP, SrcPort: 40000, DstPort: 443, TCPFlags: 2}
	for name, taken := range map[string]func(*control.NetmapResponse) (*standin.NodeState, *standin.List, standin.Kind){
		"by the state": func(doc *control.NetmapResponse) (*standin.NodeState, *standin.List, standin.Kind) {
			state := homeWord(doc)
			state.Peers = state.Peers[1:]
			return state, nil, standin.KindNetwork
		},
		"by the list": func(doc *control.NetmapResponse) (*standin.NodeState, *standin.List, standin.Kind) {
			return homeWord(doc), listOf(12, serverKey), standin.KindPeople
		},
		"with this device": func(doc *control.NetmapResponse) (*standin.NodeState, *standin.List, standin.Kind) {
			return homeWord(doc), listOf(12, 0xff), standin.KindPeople
		},
	} {
		t.Run(name, func(t *testing.T) {
			g := newDarkNode(t)
			doc := homeDoc(t, 95)
			doc.UseExit = "server"
			doc.Peers[0].AllowedIPs = append(doc.Peers[0].AllowedIPs, "0.0.0.0/0", "::/0")
			g.apply(t, doc)
			filter := dataplane.NewACLFilter(g.netfilter)
			if !g.netfilter.ExitRoute() || filter.Outbound(outside) != nil {
				t.Fatal("the exit does not work before")
			}
			gone := func(when string) {
				t.Helper()
				if g.netfilter.ExitRoute() || dataplane.NewACLFilter(g.netfilter).Outbound(outside) == nil {
					t.Errorf("%s: a packet for the internet is let out", when)
				}
				for _, p := range g.peers {
					if slices.ContainsFunc(p.AllowedIPs, func(a netip.Prefix) bool { return a.Bits() == 0 }) {
						t.Errorf("%s: %.8s carries everything", when, p.PublicKey)
					}
				}
				if g.transportDocument.UseExit != "server" {
					t.Errorf("%s: the choice of the exit is forgotten", when)
				}
			}
			state, list, kind := taken(doc)
			g.mustHear(standInSays(t, grantNow(12, kind), state, list))
			gone("taken away")
			g = g.again()
			g.load(true)
			gone("restarted")
		})
	}
}

// endingDoc has one of everything that ends, at the same time.
func endingDoc(t *testing.T, end time.Time) *control.NetmapResponse {
	at := end.UTC().Format(time.RFC3339)
	doc := homeDoc(t, 95)
	doc.Peers[1].EndsAt = at // the phone is a pass
	rule := lets(laptopAt, acl.ActionAccept, 2000, 2000)
	rule.Until = at
	doc.ACL.InboundRules = append(doc.ACL.InboundRules, rule)
	doc.ACL.OutboundRules = slices.Clone(doc.ACL.InboundRules)
	doc.Self.SharedScreen = &control.SharedScreen{People: []control.ScreenGuest{{ID: "ada", Until: at}, {ID: "bob"}}, Devices: []control.ScreenGuest{{ID: "phone", Until: at}, {ID: "laptop"}}}
	doc.Self.LANAccess = []control.LANAccess{{Mapped: "100.112.7.0/24", Until: at}, {Mapped: "100.112.2.0/24"}}
	doc.Self.LANNetworks = []control.LANNetwork{{Network: "192.168.7.0/24", Mapped: "100.112.3.0/24", Clients: []control.LANClient{{NodeID: "phone", Until: at}, {NodeID: "laptop", Until: at}, {NodeID: "server"}}}}
	return doc
}

// ends fails the test unless all of it is there, or gone, with the rest there in both cases.
func (g *darkNode) ends(when string, want bool) {
	g.t.Helper()
	guests := 1
	if want {
		guests = 2
		g.expect(when, "server+192.168.7.0/24:80,443 phone:443 laptop:80,443,2000")
	} else {
		g.expect(when, withoutPhone)
	}
	self := g.transportDocument.Self
	for what, n := range map[string]int{"people at the screen": len(self.SharedScreen.People), "devices at the screen": len(self.SharedScreen.Devices),
		"home networks": len(self.LANAccess), "clients here": len(self.LANNetworks[0].Clients) - boolInt(want)} {
		if n != guests {
			g.t.Errorf("%s: %d %s, want %d", when, n, what, guests)
		}
	}
	if g.netfilter.PortCanBeOpenedBy(net.ParseIP(phoneAt), acl.ProtocolTCP, 443) != want {
		g.t.Errorf("%s: the pass may open a port: %v", when, !want)
	}
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

// A pass of two hours in a dark of two days: a stand-in that keeps the map alive does not keep what has ended in it.
func TestWhatEndsByTheClockEndsWhileAStandInVouches(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := newDarkNode(t)
		doc := endingDoc(t, time.Now().Add(2*time.Hour))
		g.apply(t, doc)
		word := homeWord(doc)
		beat := func() {
			g.mustHear(standInSays(t, grantNow(12, standin.KindNetwork), word, nil))
			g.tendStandIn(t.Context())
			g.EnforceEnds()
			now := time.Now()
			if g.wall != nil {
				now = g.wall()
			}
			g.EnforceStaleness(now)
		}
		beat()
		time.Sleep(119 * time.Minute)
		beat()
		g.ends("two hours less a minute", true)
		time.Sleep(time.Minute)
		g.EnforceEnds()
		g.ends("two hours", false)
		for range 46 * 2 {
			time.Sleep(30 * time.Minute)
			beat()
		}
		g.ends("two days", false)
		g = g.again()
		g.load(true)
		g.ends("restarted", false)

		// The same with a computer whose clock starts in the past, and that was off meanwhile.
		g = newDarkNode(t)
		doc = endingDoc(t, time.Now().Add(26*time.Hour))
		g.apply(t, doc)
		word = homeWord(doc)
		beat()
		g.ends("before it goes off", true)
		time.Sleep(23 * time.Hour)
		beat()
		time.Sleep(5 * time.Hour)
		booted := time.Now()
		g.wall = func() time.Time { return time.Unix(100, 0).Add(time.Since(booted)) }
		g = g.again()
		g.load(true)
		beat()
		g.ends("a clock in the past", false)
		// And no such clock keeps the map after the stand-in is gone.
		time.Sleep(25 * time.Hour)
		g.EnforceStaleness(g.wall())
		if len(g.peers) != 0 {
			t.Error("a clock in the past keeps the map for good")
		}
	})
}

// An end that home brought forward is in its word alone, and one it put off is not: the earlier one counts.
func TestTheEarlierEndCounts(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := newDarkNode(t)
		doc := endingDoc(t, time.Now().Add(3*time.Hour))
		g.apply(t, doc)
		word := homeWord(endingDoc(t, time.Now().Add(30*time.Minute)))
		for i := range word.Peers {
			word.Peers[i].Overlay = doc.Peers[i].AllowedIPs
		}
		g.mustHear(standInSays(t, grantNow(12, standin.KindNetwork), word, nil))
		g.expect("before", "server+192.168.7.0/24:80,443 phone:443 laptop:80,443,2000")
		time.Sleep(30 * time.Minute)
		g.EnforceEnds()
		g.expect("home's word ends it earlier", allOpen)
	})
}

// An exit has a client as a peer, and no rule for it that could end. Home's word says when it ends.
func TestAClientOfThisExitEndsInHomesWord(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := newDarkNode(t)
		doc := homeDoc(t, 95)
		doc.ExitClients = []control.ExitClient{{NodeID: "phone", AllowedIPs: []string{phoneAt + "/32"}}, {NodeID: "laptop", AllowedIPs: []string{laptopAt + "/32"}}}
		doc.Self.LANNetworks = []control.LANNetwork{{Network: "192.168.7.0/24", Mapped: "100.112.3.0/24", Clients: []control.LANClient{{NodeID: "phone"}, {NodeID: "laptop"}}}}
		g.apply(t, doc)
		word := homeWord(doc)
		word.Peers[1].EndsAt = time.Now().Add(2 * time.Hour).UTC().Format(time.RFC3339)
		clients := func(when string, want int) {
			t.Helper()
			now := g.transportDocument
			if len(now.ExitClients) != want || len(now.Self.LANNetworks[0].Clients) != want {
				t.Errorf("%s: %d clients of the exit and %d of the home, want %d", when, len(now.ExitClients), len(now.Self.LANNetworks[0].Clients), want)
			}
		}
		for i := range 96 {
			g.mustHear(standInSays(t, grantNow(12, standin.KindNetwork), word, nil))
			g.tendStandIn(t.Context())
			g.EnforceEnds()
			g.EnforceStaleness(time.Now())
			if i < 4 {
				g.expect("before its end", allOpen)
				clients("before its end", 2)
			} else {
				g.expect("after its end", withoutPhone)
				clients("after its end", 1)
			}
			time.Sleep(30 * time.Minute)
		}
		g = g.again()
		g.load(true)
		g.expect("restarted", withoutPhone)
		clients("restarted", 1)
	})
}

func TestAnEntryAboutAnUnknownDeviceIsLeftOut(t *testing.T) {
	g := newDarkNode(t)
	doc := homeDoc(t, 95)
	g.apply(t, doc)
	list := listOf(12, newKey, phoneKey)
	list.Entries[0].ID, list.Entries[0].Devices = "", []string{}
	g.mustHear(standInSays(t, grantNow(12, standin.KindPeople), homeWord(doc), list))
	g.expect("the other one counts", withoutPhone)
	if len(g.standIn.notes.Taken) != 1 {
		t.Errorf("%+v", g.standIn.notes.Taken)
	}
}
