package dataplane

import (
	"net"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"

	"github.com/sovereign/proxy/v4/pkg/dns"
)

// ADR 0072: a gateway leaves names outside the mesh unanswered that are on a list, or asks the filter of the home.

func listOf(t *testing.T, allowed []string, names ...string) *dns.Blocklist {
	t.Helper()
	b := dns.NewBlocklistBuilder(allowed)
	if _, err := b.Add(strings.NewReader(strings.Join(names, "\n"))); err != nil {
		t.Fatal(err)
	}
	return b.Build()
}

func filtered(t *testing.T, upstream netip.AddrPort, f NameFilter) *MeshDNS {
	t.Helper()
	m := meshNames(t, upstream)
	m.Filter = func() NameFilter { return f }
	return m
}

// saysNothingIsThere checks the answer for a blocked name: no address, no error, and for how long to remember it.
func saysNothingIsThere(t *testing.T, m dnsmessage.Message) {
	t.Helper()
	if m.RCode != dnsmessage.RCodeSuccess || len(m.Answers) != 0 {
		t.Fatalf("answered %v %v, want no error and no record", m.RCode, m.Answers)
	}
	if len(m.Authorities) != 1 {
		t.Fatalf("authorities %v, want the one record that lets the device remember", m.Authorities)
	}
	if soa, ok := m.Authorities[0].Body.(*dnsmessage.SOAResource); !ok || soa.MinTTL != blockedTTL || m.Authorities[0].Header.TTL != blockedTTL {
		t.Fatalf("authority %v, want an SOA with %d s", m.Authorities[0], blockedTTL)
	}
}

func TestNameFilterAnswersABlockedNameItselfAndAsksNobody(t *testing.T) {
	g, d := meshDNSPair(t)
	up := newStubResolver(t, [4]byte{192, 0, 2, 77})
	lists := listOf(t, []string{"good.ads.example"}, "ads.example")
	if err := g.dev.SetMeshDNS(filtered(t, up.addr, NameFilter{Lists: lists})); err != nil {
		t.Fatal(err)
	}
	for _, network := range []string{"udp", "tcp"} {
		for _, name := range []string{"ads.example.", "Pixel.ADS.example.", "use-application-dns.net."} {
			m, err := ask(t, d.dev, network, name, 15*time.Second)
			if err != nil {
				t.Fatalf("%s %s: %v", network, name, err)
			}
			saysNothingIsThere(t, m)
		}
	}
	if n := up.queries.Load(); n != 0 {
		t.Fatalf("the resolver outside heard of %d blocked names, want none", n)
	}
	for _, name := range []string{"www.example.org.", "good.ads.example."} {
		m, err := ask(t, d.dev, "udp", name, 15*time.Second)
		if err != nil {
			t.Fatal(err)
		}
		if got := aOf(t, m); len(got) != 1 || got[0].String() != "192.0.2.77" {
			t.Errorf("%s: answered %v, want 192.0.2.77", name, got)
		}
	}
}

// A resolver outside may answer what the filter did not look at.
func TestNameFilterIsNotPassedByAnotherFormOfQuestion(t *testing.T) {
	g, _ := meshDNSPair(t)
	up := newStubResolver(t, [4]byte{192, 0, 2, 77})
	if err := g.dev.SetMeshDNS(filtered(t, up.addr, NameFilter{Lists: listOf(t, nil, "ads.example")})); err != nil {
		t.Fatal(err)
	}
	of := func(name string, class dnsmessage.Class) dnsmessage.Question {
		return dnsmessage.Question{Name: dnsmessage.MustNewName(name), Type: dnsmessage.TypeA, Class: class}
	}
	good, bad := of("www.example.org.", dnsmessage.ClassINET), of("ads.example.", dnsmessage.ClassINET)
	for name, c := range map[string]struct {
		asked []dnsmessage.Question
		want  dnsmessage.RCode
	}{
		"two":           {[]dnsmessage.Question{good, bad}, dnsmessage.RCodeFormatError},
		"blocked first": {[]dnsmessage.Question{bad, good}, dnsmessage.RCodeFormatError},
		"none":          {nil, dnsmessage.RCodeFormatError},
		"any class":     {[]dnsmessage.Question{of("ads.example.", dnsmessage.ClassANY)}, dnsmessage.RCodeServerFailure},
	} {
		query, err := (&dnsmessage.Message{Header: dnsmessage.Header{ID: 7, RecursionDesired: true}, Questions: c.asked}).Pack()
		if err != nil {
			t.Fatal(err)
		}
		var got dnsmessage.Message
		answer, _ := g.dev.filter.egressStack.Load().meshReply(query, netip.MustParseAddr("100.64.0.2"), false, EgressLocal, false)
		if err := got.Unpack(answer); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if got.ID != 7 || !got.Response || got.RCode != c.want || len(got.Answers) != 0 {
			t.Errorf("%s: answered %+v, want %v", name, got, c.want)
		}
	}
	if n := up.queries.Load(); n != 0 {
		t.Errorf("the resolver outside heard of %d of them, want none", n)
	}
}

func TestNameFilterCannotTouchTheNamesOfTheMesh(t *testing.T) {
	g, d := meshDNSPair(t)
	allowAllNames(g)
	if err := g.dev.SetMeshDNS(filtered(t, netip.AddrPort{}, NameFilter{Lists: listOf(t, nil, "laptop.example.com", "example.com")})); err != nil {
		t.Fatal(err)
	}
	m, err := ask(t, d.dev, "udp", "laptop.example.com.", 15*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if got := aOf(t, m); len(got) != 1 || got[0].String() != "100.64.0.9" {
		t.Errorf("answered %v, want the laptop's 100.64.0.9", got)
	}
}

func TestNameFilterHoldsForAnExitOnThisHost(t *testing.T) {
	g, d := meshDNSPair(t)
	exitUp := newStubResolver(t, [4]byte{198, 51, 100, 5})
	if err := g.dev.SetMeshDNS(filtered(t, netip.AddrPort{}, NameFilter{Lists: listOf(t, nil, "ads.example")})); err != nil {
		t.Fatal(err)
	}
	if err := g.dev.SetEgress(egressFor(deviceAddr, &EgressClient{ID: "dev", Via: EgressLocal}), exitUp.addr); err != nil {
		t.Fatal(err)
	}
	m, err := ask(t, d.dev, "udp", "ads.example.", 15*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	saysNothingIsThere(t, m)
	if exitUp.queries.Load() != 0 {
		t.Error("the exit's resolver was asked for a blocked name")
	}
}

func TestNameFilterAsksTheFilterOfTheHomeAndNotTheUsualResolver(t *testing.T) {
	g, d := meshDNSPair(t)
	usual := newStubResolver(t, [4]byte{192, 0, 2, 77})
	home := newStubResolver(t, [4]byte{0, 0, 0, 0})
	own := &OwnFilter{Addr: home.addr}
	if err := g.dev.SetMeshDNS(filtered(t, usual.addr, NameFilter{Own: own})); err != nil {
		t.Fatal(err)
	}
	if _, known := own.Answers(); known {
		t.Error("the filter is known before anybody asked it")
	}
	for _, network := range []string{"udp", "tcp"} {
		m, err := ask(t, d.dev, network, "ads.example.", 15*time.Second)
		if err != nil {
			t.Fatal(err)
		}
		if got := aOf(t, m); len(got) != 1 || got[0].String() != "0.0.0.0" {
			t.Errorf("%s: answered %v, want what the filter of the home said", network, got)
		}
	}
	if usual.queries.Load() != 0 {
		t.Error("the usual resolver was asked too")
	}
	if answers, known := own.Answers(); !answers || !known {
		t.Error("a filter that answered is not reported as one that does")
	}
}

func TestNameFilterASilentFilterOfTheHomeDoesNotTakeTheInternetAway(t *testing.T) {
	g, d := meshDNSPair(t)
	usual := newStubResolver(t, [4]byte{192, 0, 2, 77})
	var back atomic.Bool
	says := func(q []byte) []byte {
		if !back.Load() {
			return nil
		}
		return servfail(q)
	}
	own := &OwnFilter{Addr: pickyFilter(t, says, says)}
	if err := g.dev.SetMeshDNS(filtered(t, usual.addr, NameFilter{Own: own})); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		m, err := ask(t, d.dev, "udp", "www.example.org.", 15*time.Second)
		if err != nil {
			t.Fatal(err)
		}
		if got := aOf(t, m); len(got) != 1 || got[0].String() != "192.0.2.77" {
			t.Fatalf("answered %v, want the usual resolver's 192.0.2.77", got)
		}
	}
	waitUntilSilent(t, own, true)
	heard := &OwnFilter{Addr: usual.addr}
	if !heard.Probe(t.Context()) || !heard.asked.Load() {
		t.Error("a probe that was answered is not noted")
	}
	start := time.Now()
	if _, err := ask(t, d.dev, "udp", "www.example.org.", 15*time.Second); err != nil {
		t.Fatal(err)
	}
	if took := time.Since(start); took > ownFilterWait {
		t.Errorf("a name waited %s for a filter that is known to be silent", took)
	}
	// Its time over, a silent filter is tried by us, and no name waits for that.
	back.Store(true)
	// A question from before can still end now, and it puts the next try off again.
	for end := time.Now().Add(10 * time.Second); own.silent.Load(); {
		if time.Now().After(end) {
			t.Fatal("a filter that answers again is still taken for silent")
		}
		own.tryAt.Store(0)
		if _, err := ask(t, d.dev, "udp", "www.example.org.", 15*time.Second); err != nil {
			t.Fatal(err)
		}
	}
}

func waitUntilSilent(t *testing.T, own *OwnFilter, want bool) {
	t.Helper()
	for end := time.Now().Add(10 * time.Second); own.silent.Load() != want || !own.asked.Load(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("the filter is still not known as silent = %v", want)
		}
	}
}

// pickyFilter answers our own question as own says and every other one as other says; nil is no answer.
func pickyFilter(t *testing.T, own, other func(query []byte) []byte) netip.AddrPort {
	t.Helper()
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	go func() {
		buf := make([]byte, 4096)
		for {
			n, from, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			say := other
			if questionName(buf[:n]) == browserDNS {
				say = own
			}
			if out := say(buf[:n]); out != nil {
				_, _ = pc.WriteTo(out, from)
			}
		}
	}()
	return netip.MustParseAddrPort(pc.LocalAddr().String())
}

func TestNameFilterOneNameDoesNotStopTheFilterOfTheHome(t *testing.T) {
	answers := func(q []byte) []byte { end, _ := dnsQuestion(q); return noRecords(q[:end]) }
	refuses := func(q []byte) []byte { out := servfail(q); out[3] = 0x80 | 5; return out }
	drops := func([]byte) []byte { return nil }
	for name, c := range map[string]struct {
		own, other func([]byte) []byte
		usual      bool // the usual resolver answers the name
		silent     bool
	}{
		"a slow name":                     {answers, drops, true, false},
		"a filter that blocks by refusal": {answers, refuses, false, false},
		"a filter that had too many":      {refuses, refuses, true, true},
	} {
		t.Run(name, func(t *testing.T) {
			own := &OwnFilter{Addr: pickyFilter(t, c.own, c.other)}
			e := &egressStack{dial: (&net.Dialer{}).DialContext}
			if _, ok := e.askOwn(own, "udp", dnsQuery(t, "www.example.org.")); ok == c.usual {
				t.Errorf("answered by the filter: %v, want %v", ok, !c.usual)
			}
			waitUntilSilent(t, own, c.silent)
		})
	}
}

func answerWith(t *testing.T, query []byte, targets ...string) []byte {
	t.Helper()
	var m dnsmessage.Message
	if err := m.Unpack(query); err != nil {
		t.Fatal(err)
	}
	m.Response = true
	owner := m.Questions[0].Name
	for _, target := range targets {
		name := dnsmessage.MustNewName(target)
		m.Answers = append(m.Answers, dnsmessage.Resource{
			Header: dnsmessage.ResourceHeader{Name: owner, Class: dnsmessage.ClassINET, TTL: 30},
			Body:   &dnsmessage.CNAMEResource{CNAME: name},
		})
		owner = name
	}
	out, err := m.Pack()
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func TestNameFilterFindsATrackerBehindAnotherName(t *testing.T) {
	query := dnsQuery(t, "metrics.shop.example.")
	hidden := answerWith(t, query, "cdn.shop.example.", "shop.tracker.example.")
	f := NameFilter{Lists: listOf(t, nil, "tracker.example")}
	if !f.hides(query, hidden) {
		t.Error("a tracker behind a CNAME was let through")
	}
	if f.hides(query, answerWith(t, query, "cdn.shop.example.")) || f.hides(query, answerWith(t, query)) {
		t.Error("an answer without a blocked name was taken for one with")
	}
	if (NameFilter{Lists: listOf(t, []string{"shop.example"}, "tracker.example")}).hides(query, hidden) {
		t.Error("an exception for the name asked for must cover what it leads through")
	}
	for cut := range hidden {
		f.hides(query, hidden[:cut]) // a broken answer must not stop the gateway
	}
}

func TestReadNameStopsAtANameThatLeadsBackToItself(t *testing.T) {
	b := append(make([]byte, 12), 1, 'a', 0xc0, 12)
	if name, ok := readName(b, 12); ok {
		t.Errorf("read %q from a name without an end", name)
	}
}
