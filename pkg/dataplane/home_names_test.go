package dataplane

import (
	"context"
	"encoding/binary"
	"io"
	"net"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"

	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/dns"
)

// homeDNS is the resolver of a home, over UDP and TCP. It answers the names it has, for each kind, and keeps what it heard.
type homeDNS struct {
	addr  netip.AddrPort
	has   map[string][]dnsmessage.ResourceBody
	code  atomic.Uint32 // for every name, when it is not 0
	mute  atomic.Bool
	cut   atomic.Bool   // answers over UDP that they are cut off
	slow  time.Duration // for a name that it does not have
	mu    sync.Mutex
	heard []string
}

func newHomeDNS(t *testing.T, has map[string][]dnsmessage.ResourceBody) *homeDNS {
	t.Helper()
	h := &homeDNS{has: has}
	var pc net.PacketConn
	var l net.Listener
	var err error
	for range 20 { // the same port for both
		if pc, err = net.ListenPacket("udp", "127.0.0.1:0"); err != nil {
			t.Fatal(err)
		}
		if l, err = net.Listen("tcp", pc.LocalAddr().String()); err == nil {
			break
		}
		_ = pc.Close()
	}
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = pc.Close(), l.Close() })
	h.addr = netip.MustParseAddrPort(pc.LocalAddr().String())
	go func() {
		buf := make([]byte, 4096)
		for {
			n, from, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			if out := h.answer(buf[:n], h.cut.Load()); out != nil {
				_, _ = pc.WriteTo(out, from)
			}
		}
	}()
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			var size [2]byte
			if _, err := io.ReadFull(c, size[:]); err == nil {
				q := make([]byte, binary.BigEndian.Uint16(size[:]))
				if _, err := io.ReadFull(c, q); err == nil {
					if out := h.answer(q, false); out != nil {
						_, _ = c.Write(append(binary.BigEndian.AppendUint16(nil, uint16(len(out))), out...))
					}
				}
			}
			_ = c.Close()
		}
	}()
	return h
}

func (h *homeDNS) answer(query []byte, cut bool) []byte {
	var m dnsmessage.Message
	if m.Unpack(query) != nil || len(m.Questions) != 1 {
		return nil
	}
	q := m.Questions[0]
	h.mu.Lock()
	h.heard = append(h.heard, strings.ToLower(q.Name.String()))
	h.mu.Unlock()
	if h.mute.Load() {
		return nil
	}
	m.Response, m.Authoritative, m.Truncated, m.Additionals = true, true, cut, nil
	if m.RCode = dnsmessage.RCode(h.code.Load()); m.RCode == 0 && !cut {
		bodies, there := h.has[strings.ToLower(q.Name.String())]
		if !there {
			time.Sleep(h.slow)
			m.RCode = dnsmessage.RCodeNameError
		}
		for _, b := range bodies {
			r := dnsmessage.Resource{Header: dnsmessage.ResourceHeader{Name: q.Name, Class: dnsmessage.ClassINET, TTL: 3600}, Body: b}
			switch b.(type) {
			case *dnsmessage.AResource:
				r.Header.Type = dnsmessage.TypeA
			case *dnsmessage.AAAAResource:
				r.Header.Type = dnsmessage.TypeAAAA
			case *dnsmessage.TXTResource:
				r.Header.Type = dnsmessage.TypeTXT
			}
			if r.Header.Type == q.Type {
				m.Answers = append(m.Answers, r)
			}
		}
		// A resolver may say more than it was asked.
		m.Authorities = []dnsmessage.Resource{{Header: dnsmessage.ResourceHeader{Name: dnsmessage.MustNewName("home.example."), Class: dnsmessage.ClassINET, TTL: 60},
			Body: &dnsmessage.NSResource{NS: dnsmessage.MustNewName("secret.home.example.")}}}
		m.Additionals = []dnsmessage.Resource{{Header: dnsmessage.ResourceHeader{Name: dnsmessage.MustNewName("secret.home.example."), Class: dnsmessage.ClassINET, TTL: 60},
			Body: aRecord("192.168.7.66")}}
	}
	out, err := m.Pack()
	if err != nil {
		return nil
	}
	return out
}

func (h *homeDNS) was() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]string(nil), h.heard...)
}

// split is the names of the mesh with one ending that the home answers.
func split(t *testing.T, upstream netip.AddrPort, h *homeDNS, endings ...string) *MeshDNS {
	t.Helper()
	m := meshNames(t, upstream)
	home := &HomeNames{Endings: endings, At: &OwnFilter{Addr: h.addr, Ask: endings[0]}}
	m.Home = func() *HomeNames { return home }
	return m
}

func TestANameOfTheHomeGoesToTheHomeAndEveryOtherNameDoesNot(t *testing.T) {
	g, d := meshDNSPair(t)
	usual := newStubResolver(t, [4]byte{192, 0, 2, 77})
	home := newHomeDNS(t, map[string][]dnsmessage.ResourceBody{
		"home.example.": {aRecord("203.0.113.1")}, "blog.home.example.": {aRecord("203.0.113.9")}, "x.box.internal.": {aRecord("203.0.113.8")}})
	m := split(t, usual.addr, home, "home.example", "internal")
	// A list does not take a name of the home away, and a filter of the home hears nothing of the rest.
	m.Filter = func() NameFilter { return NameFilter{Lists: listOf(t, nil, "blog.home.example")} }
	if err := g.dev.SetMeshDNS(m); err != nil {
		t.Fatal(err)
	}
	for _, network := range []string{"udp", "tcp"} {
		resolves(t, d.dev, network, "BLOG.home.example.", "203.0.113.9")
		resolves(t, d.dev, network, "home.example.", "203.0.113.1")
		resolves(t, d.dev, network, "x.box.internal.", "203.0.113.8")
		if len(home.was()) < 3 || usual.queries.Load() != 0 {
			t.Fatalf("%s: the home heard %v, the usual resolver %d questions", network, home.was(), usual.queries.Load())
		}
		heard := len(home.was())
		for _, name := range []string{"www.example.org.", "myhome.example.", "home.example.org."} {
			resolves(t, d.dev, network, name, "192.0.2.77")
		}
		resolves(t, d.dev, network, "phone.example.com.", deviceAddr)
		if got := home.was()[heard:]; len(got) != 0 {
			t.Errorf("%s: the home heard %v", network, got)
		}
		usual.queries.Store(0)
	}
}

// The mesh's own names come first, whatever ending is chosen.
func TestAnEndingCannotTakeTheNamesOfTheMesh(t *testing.T) {
	g, d := meshDNSPair(t)
	home := newHomeDNS(t, map[string][]dnsmessage.ResourceBody{"phone.example.com.": {aRecord("203.0.113.9")}})
	if err := g.dev.SetMeshDNS(split(t, netip.AddrPort{}, home, "com", "example.com")); err != nil {
		t.Fatal(err)
	}
	resolves(t, d.dev, "udp", "phone.example.com.", deviceAddr)
	if got := home.was(); len(got) != 0 {
		t.Errorf("the home heard %v", got)
	}
}

func TestANameOfTheHomeIsNeverAskedOfAnybodyElse(t *testing.T) {
	for name, broken := range map[string]func(*homeDNS){"silent": func(h *homeDNS) { h.mute.Store(true) },
		"refuses": func(h *homeDNS) { h.code.Store(uint32(dnsmessage.RCodeRefused)) }, "fails": func(h *homeDNS) { h.code.Store(uint32(dnsmessage.RCodeServerFailure)) }} {
		t.Run(name, func(t *testing.T) {
			usual := newStubResolver(t, [4]byte{192, 0, 2, 77})
			home := newHomeDNS(t, nil)
			broken(home)
			e := homeStack(t, usual.addr, home, nil)
			m := tell(t, e, "nas.home.example.", dnsmessage.TypeA, false)
			if m.RCode != dnsmessage.RCodeServerFailure || len(m.Answers) != 0 {
				t.Errorf("answered %+v", m)
			}
			// One without a class that we read goes nowhere either.
			query := dnsQuery(t, "nas.home.example.")
			query[len(query)-1] = 3
			if got, _ := e.meshReply(query, netip.MustParseAddr(deviceAddr), false, EgressNone, false); len(got) < 12 || got[3]&0x0f != 5 {
				t.Errorf("another class: %v", got)
			}
			if usual.queries.Load() != 0 {
				t.Error("the usual resolver heard a name of the home")
			}
		})
	}
}

// homeStack answers names with a table of services and a policy, without a tunnel in between.
func homeStack(t *testing.T, upstream netip.AddrPort, home *homeDNS, f *filteredTUN) *egressStack {
	t.Helper()
	e := &egressStack{dial: (&net.Dialer{}).DialContext}
	if f != nil {
		e.visibility, e.homeNames, e.away, e.isPass = f.nameVisibility, f.homeNames, f.awayFor, f.isPass
	}
	e.mesh.Store(split(t, upstream, home, "home.example"))
	return e
}

func tell(t *testing.T, e *egressStack, name string, kind dnsmessage.Type, tcp bool) dnsmessage.Message {
	t.Helper()
	query, _ := dnsAnswer(t, name, kind)
	var m dnsmessage.Message
	answer, due := e.meshReply(query, netip.MustParseAddr(deviceAddr), tcp, EgressNone, false)
	time.Sleep(time.Until(due))
	if err := m.Unpack(answer); err != nil {
		t.Fatalf("%s %v: %v", name, kind, err)
	}
	return m
}

func TestADeviceHearsOnlyTheNamesOfWhatItMayOpen(t *testing.T) {
	six := func(a string) *dnsmessage.AAAAResource {
		return &dnsmessage.AAAAResource{AAAA: netip.MustParseAddr(a).As16()}
	}
	homeNothingAfter = time.Millisecond
	t.Cleanup(func() { homeNothingAfter = 500 * time.Millisecond })
	home := newHomeDNS(t, map[string][]dnsmessage.ResourceBody{
		"files.home.example.":  {aRecord(homeAt), six("2001:db8::9")},
		"router.home.example.": {aRecord("192.168.7.1"), six("2001:db8::1"), &dnsmessage.TXTResource{TXT: []string{"v2"}}},
		"two.home.example.":    {aRecord("192.168.7.1"), aRecord(homeAt)},
		"blog.home.example.":   {aRecord("203.0.113.9"), six("2001:db8::7")},
		"six.home.example.":    {six("fd12::5")},
		"both.home.example.":   {six("fd12::5"), six("2001:db8::7")},
		"zero.home.example.":   {aRecord("0.0.0.0")},
		"self.home.example.":   {aRecord("127.0.0.1")},
		"mesh.home.example.":   {aRecord("100.64.0.9")},
	})
	node := netip.MustParseAddr(meshAddr)
	f, may := homeGateway(t, NewServiceTable([]ServiceAddress{homeService(homeAt+":445", serviceAt+":445", meshAddr+":4451")}), node, 4451)
	e := homeStack(t, netip.AddrPort{}, home, f)
	unknown := tell(t, e, "ghost.home.example.", dnsmessage.TypeA, false)
	if unknown.RCode != dnsmessage.RCodeSuccess || len(unknown.Answers) != 0 || len(unknown.Authorities) != 1 || unknown.Authorities[0].Header.TTL != homeNameTTL {
		t.Fatalf("an unknown name: %+v", unknown)
	}
	for _, tcp := range []bool{false, true} {
		for name, want := range map[string][]string{"files": {serviceAt}, "two": {serviceAt, serviceAt}, "blog": {"203.0.113.9"},
			"router": nil, "zero": nil, "self": nil, "mesh": nil, "six": nil} {
			m := tell(t, e, name+".home.example.", dnsmessage.TypeA, tcp)
			got := aOf(t, m)
			if len(got) != len(want) {
				t.Errorf("%s: %v, want %v", name, got, want)
				continue
			}
			for i := range got {
				if got[i].String() != want[i] || m.Answers[i].Header.TTL > homeNameTTL {
					t.Errorf("%s: %v for %d s, want %v", name, got, m.Answers[i].Header.TTL, want)
				}
			}
			if want == nil && !sameShape(m, unknown) {
				t.Errorf("%s: %+v tells it from a name that is not there", name, m)
			}
			if want != nil && len(m.Authorities)+len(m.Additionals) != 0 {
				t.Errorf("%s says more than it was asked: %+v", name, m)
			}
		}
		for name, want := range map[string]int{"blog": 1, "files": 0, "router": 0, "six": 0, "both": 2, "ghost": 0} {
			m := tell(t, e, name+".home.example.", dnsmessage.TypeAAAA, tcp)
			if len(m.Answers) != want || want == 0 && !sameShape(m, unknown) {
				t.Errorf("%s, IPv6: %+v, want %d", name, m, want)
			}
			for _, a := range m.Answers {
				if r, ok := a.Body.(*dnsmessage.AAAAResource); !ok || r.AAAA != six("2001:db8::7").AAAA {
					t.Errorf("%s, IPv6: %+v", name, a)
				}
			}
		}
	}
	// Nothing that lists names, or says more of a thing, is even asked.
	heard := len(home.was())
	for _, kind := range []dnsmessage.Type{dnsmessage.TypeTXT, dnsmessage.TypePTR, dnsmessage.TypeSRV, dnsmessage.TypeNS, dnsmessage.TypeALL, 47, 251, dnsmessage.TypeAXFR} {
		for _, name := range []string{"router.home.example.", "ghost.home.example."} {
			if m := tell(t, e, name, kind, true); !sameShape(m, unknown) {
				t.Errorf("%s, %v: %+v", name, kind, m)
			}
		}
	}
	if got := home.was()[heard:]; len(got) != 0 {
		t.Errorf("the home was asked %v", got)
	}
	if m := tell(t, e, "files.home.example.", dnsTypeHTTPS, false); !sameShape(m, unknown) {
		t.Errorf("HTTPS: %+v", m)
	}
	// Once the access is taken away, the name is gone.
	may.UpdatePolicy(devicePolicy(deviceAddr, nil, nil))
	if m := tell(t, e, "files.home.example.", dnsmessage.TypeA, false); !sameShape(m, unknown) {
		t.Errorf("without the access: %+v", m)
	}
	// And a device of the mesh it may open is named by the home too.
	may.UpdatePolicy(devicePolicy(deviceAddr, []acl.CompiledFilterRule{rule("100.64.0.9", acl.ProtocolTCP, 22, acl.ActionAccept)}, nil))
	if got := aOf(t, tell(t, e, "mesh.home.example.", dnsmessage.TypeA, false)); len(got) != 1 || got[0].String() != "100.64.0.9" {
		t.Errorf("mesh: %v", got)
	}
}

// A name that the device may not know of costs the home as many questions as one that is not there, and both take the same
// time, however much sooner the resolver answers the one that it has.
func TestTheTimeOfAnAnswerDoesNotTellWhatStandsInTheHome(t *testing.T) {
	home := newHomeDNS(t, map[string][]dnsmessage.ResourceBody{"files.home.example.": {aRecord(homeAt)}, "router.home.example.": {aRecord("192.168.7.1")}})
	home.slow = 120 * time.Millisecond
	f, _ := homeGateway(t, NewServiceTable([]ServiceAddress{homeService(homeAt+":445", serviceAt+":445", meshAddr+":4451")}), netip.MustParseAddr(meshAddr), 4451)
	e := homeStack(t, netip.AddrPort{}, home, f)
	for _, kind := range []dnsmessage.Type{dnsmessage.TypeA, dnsmessage.TypeAAAA, dnsTypeHTTPS} {
		asked := map[string]int{}
		for _, name := range []string{"router", "ghost"} {
			before, start := len(home.was()), time.Now()
			tell(t, e, name+".home.example.", kind, false)
			if took := time.Since(start); took < homeNothingAfter || took > 2*homeNothingAfter {
				t.Errorf("%s, %v: after %v", name, kind, took)
			}
			asked[name] = len(home.was()) - before
		}
		if asked["router"] != asked["ghost"] {
			t.Errorf("%v: %v questions", kind, asked)
		}
		start := time.Now()
		if tell(t, e, "files.home.example.", kind, false); time.Since(start) > homeNothingAfter {
			t.Errorf("files, %v: it may be opened and is held up for %v", kind, time.Since(start))
		}
	}
}

func TestANameOfTheHomeThatIsCutOffIsAskedAgainOverTCP(t *testing.T) {
	home := newHomeDNS(t, map[string][]dnsmessage.ResourceBody{"blog.home.example.": {aRecord("203.0.113.9")}})
	home.cut.Store(true)
	m := tell(t, homeStack(t, netip.AddrPort{}, home, nil), "blog.home.example.", dnsmessage.TypeA, false)
	if got := aOf(t, m); len(got) != 1 || m.Truncated {
		t.Errorf("%+v", m)
	}
}

// A device that uses the Internet through another one still asks its own gateway for the names of the home, and no exit
// hears them.
func TestANameOfTheHomeHoldsWhateverTheExit(t *testing.T) {
	for exit, via := range map[string]EgressVia{"exit here": EgressLocal, "exit elsewhere": EgressMesh} {
		t.Run(exit, func(t *testing.T) {
			g, d := meshDNSPair(t)
			exitUp := newStubResolver(t, [4]byte{198, 51, 100, 5})
			home := newHomeDNS(t, map[string][]dnsmessage.ResourceBody{"blog.home.example.": {aRecord("203.0.113.9")}})
			if err := g.dev.SetEgress(egressFor(deviceAddr, &EgressClient{ID: "dev", Via: via}), exitUp.addr); err != nil {
				t.Fatal(err)
			}
			if err := g.dev.SetMeshDNS(split(t, netip.AddrPort{}, home, "home.example")); err != nil {
				t.Fatal(err)
			}
			resolves(t, d.dev, "udp", "blog.home.example.", "203.0.113.9")
			if exitUp.queries.Load() != 0 {
				t.Error("the exit heard a name of the home")
			}
		})
	}
}

func TestTheHomeIsKnownToAnswerByAQuestionForItsOwnEnding(t *testing.T) {
	home := newHomeDNS(t, nil)
	at := &OwnFilter{Addr: home.addr, Ask: "home.example"}
	if !at.Probe(context.Background()) || home.was()[0] != "home.example." {
		t.Errorf("heard %v", home.was())
	}
	home.mute.Store(true)
	e := homeStack(t, netip.AddrPort{}, home, nil)
	m := e.mesh.Load()
	tell(t, e, "nas.home.example.", dnsmessage.TypeA, false)
	waitUntilSilent(t, m.Home().At, true)
	home.mute.Store(false)
	start := time.Now()
	tell(t, e, "nas.home.example.", dnsmessage.TypeA, false)
	if took := time.Since(start); took > ownFilterWait {
		t.Errorf("waited %s", took)
	}
}

func FuzzOnlyWhatMay(f *testing.F) {
	query, answer := dnsAnswer(&testing.T{}, "files.home.example.", dnsmessage.TypeA, aRecord(homeAt), aRecord("203.0.113.9"))
	f.Add(query, answer)
	f.Fuzz(func(t *testing.T, _, answer []byte) {
		none := func(netip.Addr) (netip.Addr, bool) { return netip.Addr{}, false }
		if there, _ := onlyWhatMay(answer, none, func(netip.Addr, *dns.Door) bool { return false }); !there {
			return
		}
		if answer = answersAlone(answer); answer == nil {
			return
		}
		eachRecord(answer, dnsTypeA, func(_ []byte, from, to int) {
			if a, ok := netip.AddrFromSlice(answer[from:to]); ok && !ofTheInternet(a) {
				t.Errorf("%s got out", a)
			}
		})
	})
}

// Every device of a gateway shares the places for questions. One that asks for many names which are not there must not
// keep a name of the mesh from the others while its answers wait.
func TestAnswersThatWaitLeaveRoomForOthers(t *testing.T) {
	homeNothingAfter = 3 * time.Second
	t.Cleanup(func() { homeNothingAfter = 500 * time.Millisecond })
	g, d := meshDNSPair(t)
	allowAllNames(g)
	home := newHomeDNS(t, nil)
	names := meshNames(t, netip.AddrPort{})
	at := split(t, netip.AddrPort{}, home, "home.example").Home
	names.Home = at
	if err := g.dev.SetMeshDNS(names); err != nil {
		t.Fatal(err)
	}
	if _, err := ask(t, d.dev, "udp", "phone.mesh.", 5*time.Second); err != nil {
		t.Fatal(err)
	}
	c, err := d.dev.DialContext(context.Background(), "udp", netip.AddrPortFrom(ExitDNS, 53).String())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	query := dnsQuery(t, "ghost.home.example.")
	for deadline := time.Now().Add(2 * time.Second); len(home.was()) < meshDNSMaxInFlight+20 && time.Now().Before(deadline); {
		if _, err := c.Write(query); err != nil {
			t.Fatal(err)
		}
		time.Sleep(time.Millisecond)
	}
	if heard := len(home.was()); heard < meshDNSMaxInFlight+20 {
		t.Errorf("only %d questions found a place", heard)
	}
	start := time.Now()
	if _, err := ask(t, d.dev, "udp", "phone.mesh.", time.Second); err != nil || time.Since(start) > 500*time.Millisecond {
		t.Errorf("a name of the mesh: %v after %v", err, time.Since(start))
	}
}
