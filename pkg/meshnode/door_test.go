package meshnode

import (
	"bufio"
	"context"
	"encoding/json"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
	"github.com/sovereign/proxy/v4/pkg/door"
)

func TestTheDoorOfThisComputer(t *testing.T) {
	dir := t.TempDir()
	socket, list := filepath.Join(dir, "door.sock"), filepath.Join(dir, "pages.json")
	policy, whois := acl.NewNetstackFilter(), newWhoisState()
	for _, wrong := range [][2]string{{socket, ""}, {"", list}, {"door.sock", list}} {
		if _, err := newDoorway(wrong[0], wrong[1], policy, whois); err == nil {
			t.Errorf("%q was taken", wrong)
		}
	}
	if w, err := newDoorway("", "", policy, whois); w != nil || err != nil {
		t.Error("a node without a door has one")
	}
	w, err := newDoorway(socket, list, policy, whois)
	if err != nil {
		t.Fatal(err)
	}

	w.programs = []netip.AddrPort{netip.MustParseAddrPort("127.0.0.1:2342")}

	t.Run("gets the list as neronet-door reads it", func(t *testing.T) {
		pages := []control.DoorPage{{ID: "svc-1", Name: "photos.home.example.org", Scheme: "http", Address: "127.0.0.1:2342"},
			{ID: "svc-2", Name: "broken.home.example.org", Scheme: "http", Address: "nowhere"}}
		if err := w.write(pages); err != nil {
			t.Fatal(err)
		}
		raw, err := os.ReadFile(list)
		var got []door.Service
		if err != nil || json.Unmarshal(raw, &got) != nil || len(got) != 1 {
			t.Fatalf("%s, %v", raw, err)
		}
		if err := got[0].Check(nil); err != nil || got[0].ID != "svc-1" {
			t.Errorf("%+v: %v", got[0], err)
		}
		if is, _ := os.Stat(list); is.Mode().Perm() != 0o640 {
			t.Errorf("mode %v", is.Mode())
		}
		before, _ := os.Stat(list)
		if err := w.write(pages); err != nil {
			t.Fatal(err)
		}
		if after, _ := os.Stat(list); !os.SameFile(before, after) {
			t.Error("the same list was written again")
		}
		if left, _ := os.ReadDir(dir); len(left) != 1 {
			t.Errorf("left behind: %v", left)
		}
		if err := w.write(nil); err != nil {
			t.Fatal(err)
		}
		if raw, _ := os.ReadFile(list); string(raw) != "[]\n" {
			t.Errorf("no page is %q", raw)
		}
	})

	t.Run("is opened by who may use the program, and is somebody", func(t *testing.T) {
		phone, other := netip.MustParseAddr("100.64.0.3"), netip.MustParseAddr("100.64.0.4")
		accept := func(from netip.Addr) acl.CompiledFilterRule {
			return acl.CompiledFilterRule{AllowedPeerVIP: net.IP(from.AsSlice()), Protocol: acl.ProtocolTCP,
				PortRanges: []acl.PortRange{{Start: 2342, End: 2342}}, Action: acl.ActionAccept}
		}
		policy.UpdatePolicy(&acl.CompiledPeerPolicy{NodeID: "nas", OverlayIPv4: net.ParseIP("100.64.0.2"), Epoch: 1,
			InboundRules: []acl.CompiledFilterRule{accept(phone), accept(other)}})
		whois.publish([]whoisDevice{{NodeID: "node-phone", Addresses: []string{phone.String()}}}, nil)
		page := func(port uint16) dataplane.ServiceAddress {
			return dataplane.ServiceAddress{Page: "svc-1", Node: netip.AddrPortFrom(netip.MustParseAddr("100.64.0.2"), port)}
		}
		if !w.may(phone, page(2342), false) || w.may(phone, page(80), false) || w.may(other, page(2342), false) {
			t.Error("the wrong ones may come in")
		}
		l, err := net.Listen("unix", socket)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = l.Close() }()
		c, err := w.bring(context.Background(), dataplane.PageVisit{From: phone, Page: "svc-1", Plain: true})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = c.Close() }()
		there, err := l.Accept()
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = there.Close() }()
		line, _ := bufio.NewReader(there).ReadBytes('\n')
		var v door.Visit
		if json.Unmarshal(line, &v) != nil || v != (door.Visit{Service: "svc-1", Device: "node-phone", From: phone, Plain: true}) {
			t.Errorf("the door is told %s", line)
		}
		whois.publish(nil, nil)
		if w.may(phone, page(2342), false) {
			t.Error("a device that is gone may come in")
		}
		if _, err := w.bring(context.Background(), dataplane.PageVisit{From: phone, Page: "svc-1"}); err == nil {
			t.Error("a device that is gone was brought")
		}
	})
}

func TestAPageLeadsToWhatThisMachineOffers(t *testing.T) {
	dir := t.TempDir()
	w, err := newDoorway(filepath.Join(dir, "door.sock"), filepath.Join(dir, "pages.json"), acl.NewNetstackFilter(), newWhoisState())
	if err != nil {
		t.Fatal(err)
	}
	home := newLANShares([]netip.Prefix{netip.MustParsePrefix("192.168.1.0/24")}, netip.Addr{}, net.Listen, everybody)
	home.own = func() []netip.Addr { return []netip.Addr{netip.MustParseAddr("192.168.1.20")} }
	var pages []control.DoorPage
	w.programs = []netip.AddrPort{netip.MustParseAddrPort("127.0.0.1:80")}
	for id, at := range map[string]string{"own": "127.0.0.1:80", "own, not named": "127.0.0.1:9200", "nas": "192.168.1.50:80", "machine": "192.168.1.20:80",
		"mapped machine": "[::ffff:192.168.1.20]:80", "mapped nas": "[::ffff:192.168.1.50]:80", "everybody": "192.168.1.255:80",
		"next door": "192.168.77.9:80", "other loopback": "127.0.0.2:80", "nowhere": "nowhere"} {
		pages = append(pages, control.DoorPage{ID: id, Name: id, Scheme: "http", Address: at})
	}
	var none *lanShares
	for _, c := range []struct {
		name   string
		offers func(netip.AddrPort) bool
		want   []string
	}{
		{"a home network", home.offers, []string{"nas", "own"}},
		{"no network", none.offers, []string{"own"}},
		{"nobody to ask", nil, []string{"own"}},
	} {
		w.offers = c.offers
		if err := w.write(pages); err != nil {
			t.Fatal(err)
		}
		raw, err := os.ReadFile(w.list)
		var list []door.Service
		if err != nil || json.Unmarshal(raw, &list) != nil {
			t.Fatalf("%s, %v", raw, err)
		}
		var got []string
		for _, s := range list {
			got = append(got, s.ID)
		}
		slices.Sort(got)
		if !slices.Equal(got, c.want) {
			t.Errorf("with %s the door opens %v, want %v", c.name, got, c.want)
		}
		for _, s := range w.states() {
			if want := slices.Contains(c.want, s.ID); (s.State == door.Refused) == want {
				t.Errorf("with %s, %s is said to be %s", c.name, s.ID, s.State)
			}
		}
	}
}

func TestTheNodeSaysHowItsPagesAreDoing(t *testing.T) {
	dir := t.TempDir()
	w, err := newDoorway(filepath.Join(dir, "door.sock"), filepath.Join(dir, "pages.json"), acl.NewNetstackFilter(), newWhoisState())
	if err != nil {
		t.Fatal(err)
	}
	if got := w.states(); got != nil {
		t.Errorf("without a page: %v", got)
	}
	w.programs = []netip.AddrPort{netip.MustParseAddrPort("127.0.0.1:1")}
	page := func(id string) control.DoorPage {
		return control.DoorPage{ID: id, Name: id + ".home.example.org", Scheme: "http", Address: "127.0.0.1:1"}
	}
	if err := w.write([]control.DoorPage{page("a"), page("b")}); err != nil {
		t.Fatal(err)
	}
	if got := w.states(); len(got) != 2 || got[0] != (control.DoorPageState{ID: "a", State: "door_closed"}) {
		t.Errorf("without a door: %v", got)
	}
	var said atomic.Pointer[[]door.State]
	l, err := net.Listen("unix", w.socket)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close() })
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			line, _ := bufio.NewReader(c).ReadString('\n')
			if strings.Contains(line, `"states":true`) {
				_ = json.NewEncoder(c).Encode(said.Load())
			}
			_ = c.Close()
		}
	}()
	key := strings.Repeat("0a", 32)
	for _, c := range []struct {
		said door.State
		want []control.DoorPageState
	}{
		{door.State{ID: "b", State: door.OtherKey, Key: key}, []control.DoorPageState{{ID: "b", State: "other_key", Key: key}}},
		{door.State{ID: "b", State: door.Answers, Key: key}, []control.DoorPageState{{ID: "b", State: "answers"}}},
		{door.State{ID: "b", State: door.OtherKey, Key: strings.Repeat("k", 900_000)}, []control.DoorPageState{{ID: "b", State: "other_key"}}},
		{door.State{ID: "b", State: door.OtherKey, Key: strings.ToUpper(key)}, []control.DoorPageState{{ID: "b", State: "other_key"}}},
		{door.State{ID: "b", State: "<BAD>"}, nil},
		{door.State{ID: "stranger", State: door.Answers}, nil},
	} {
		said.Store(&[]door.State{c.said})
		if got := w.states(); !slices.Equal(got, c.want) {
			t.Errorf("a door that says %.80v is passed on as %.80v", c.said, got)
		}
	}
}

func TestTheNodeCarriesTheRequestAndTheCertificateOfItsDoor(t *testing.T) {
	dir := t.TempDir()
	w, err := newDoorway(filepath.Join(dir, "door.sock"), filepath.Join(dir, "pages.json"), acl.NewNetstackFilter(), newWhoisState())
	if err != nil {
		t.Fatal(err)
	}
	var says atomic.Pointer[door.Request]
	l, err := net.Listen("unix", w.socket)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close() })
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			var asked door.Visit
			if json.NewDecoder(c).Decode(&asked) == nil && asked.Request && !asked.States {
				_ = json.NewEncoder(c).Encode(says.Load())
			}
			_ = c.Close()
		}
	}()
	const name = "*.home.example.org"
	good := door.Request{Name: name, PublicKey: []byte("key"), Signature: []byte("signature"), InUse: strings.Repeat("0a", 32)}
	says.Store(&good)
	if err := w.offer(nil); err != nil || w.request() != nil {
		t.Errorf("the door is asked although nobody gets it a certificate: %v", err)
	}
	if err := w.offer(&control.DoorCertificate{Name: name, Chain: "chain"}); err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(filepath.Join(dir, door.OffersFile))
	var told door.Offer
	if json.Unmarshal(raw, &told) != nil || told != (door.Offer{Name: name, Chain: "chain"}) {
		t.Errorf("the door is told %s", raw)
	}
	if got := w.request(); got == nil || *got != (control.DoorRequest{PublicKey: "a2V5", Signature: "c2lnbmF0dXJl", InUse: good.InUse}) {
		t.Errorf("passed on: %+v", got)
	}
	for what, change := range map[string]func(*door.Request){
		"for another name": func(r *door.Request) { r.Name = "*.example.org" }, "without a key": func(r *door.Request) { r.PublicKey = nil },
		"without a signature": func(r *door.Request) { r.Signature = nil }, "with a long key": func(r *door.Request) { r.PublicKey = make([]byte, 129) },
		"with a long signature": func(r *door.Request) { r.Signature = make([]byte, 129) }, "with no fingerprint": func(r *door.Request) { r.InUse = "x" },
	} {
		bad := good
		change(&bad)
		says.Store(&bad)
		if got := w.request(); got != nil {
			t.Errorf("a request %s was passed on: %+v", what, got)
		}
	}
	says.Store(nil)
	if got := w.request(); got != nil {
		t.Errorf("a door that asks for nothing asks for %+v", got)
	}
}

func TestAnEntranceOpensWhatHasALink(t *testing.T) {
	dir := t.TempDir()
	policy, whois := acl.NewNetstackFilter(), newWhoisState()
	w, err := newDoorway(filepath.Join(dir, "door.sock"), filepath.Join(dir, "pages.json"), policy, whois)
	if err != nil {
		t.Fatal(err)
	}
	server := netip.MustParseAddr("100.64.0.9")
	policy.UpdatePolicy(&acl.CompiledPeerPolicy{NodeID: "nas", OverlayIPv4: net.ParseIP("100.64.0.2"), Epoch: 1, InboundRules: []acl.CompiledFilterRule{{
		AllowedPeerVIP: net.IP(server.AsSlice()), Protocol: acl.ProtocolTCP, PortRanges: []acl.PortRange{{Start: 2342, End: 2342}}, Action: acl.ActionAccept}}})
	whois.publish([]whoisDevice{{NodeID: "node-server", Addresses: []string{server.String()}}}, nil)
	page := dataplane.ServiceAddress{Page: "svc-1", Node: netip.MustParseAddrPort("100.64.0.2:2342")}
	other := page
	other.Page = "svc-2"
	now := time.Now().Truncate(time.Second)
	link := control.DoorLink{ID: "l1", ServiceID: "svc-1", Name: "photos.home.example.org", SecretSHA256: strings.Repeat("0a", 32), EndsAt: now.Add(time.Hour).UTC().Format(time.RFC3339)}
	bad := link
	bad.ID, bad.EndsAt = "l2", "tomorrow"
	written := func() string {
		raw, err := os.ReadFile(filepath.Join(dir, door.LinksFile))
		if err != nil {
			t.Fatal(err)
		}
		return string(raw)
	}
	if w.may(server, page, true) {
		t.Error("an entrance opens a page that has no link")
	}
	w.links = []control.DoorLink{link, bad}
	if changed, err := w.writeLinks(now); err != nil || !changed {
		t.Fatalf("%v %v", changed, err)
	}
	var got []door.Link
	if json.Unmarshal([]byte(written()), &got) != nil || len(got) != 1 || got[0].Service != "svc-1" || !got[0].EndsAt.Equal(now.Add(time.Hour)) {
		t.Errorf("the door is told %s", written())
	}
	if !w.may(server, page, true) || w.may(server, other, true) {
		t.Error("the wrong pages are open")
	}
	if changed, _ := w.writeLinks(now); changed {
		t.Error("the same links are a change")
	}

	l, err := net.Listen("unix", w.socket)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = l.Close() }()
	told := make(chan string, 4)
	at := now.Add(-90 * time.Second)
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			line, _ := bufio.NewReader(c).ReadString('\n')
			told <- line
			_ = json.NewEncoder(c).Encode([]door.LinkUse{{ID: "l1", At: at.Add(-time.Hour)}, {ID: "l1", At: at}, {ID: "stranger", At: at}, {ID: "l2", At: at}})
			_ = c.Close()
		}
	}()
	c, err := w.bring(context.Background(), dataplane.PageVisit{From: server, Page: "svc-1", Entrance: true})
	if err != nil {
		t.Fatal(err)
	}
	_ = c.Close()
	if line := <-told; line != `{"service":"svc-1","device":"","from":"100.64.0.9","entrance":true}`+"\n" {
		t.Errorf("the door is told %s", line)
	}
	want := []control.LinkUse{{ID: "l1", At: at.UTC().Truncate(time.Minute).Format(time.RFC3339)}}
	if got := w.linkUses(); !slices.Equal(got, want) {
		t.Errorf("uses %v, want %v", got, want)
	}

	if changed, _ := w.writeLinks(now.Add(time.Hour)); !changed || written() != "[]\n" || w.may(server, page, true) || w.linkUses() != nil {
		t.Errorf("after its end the link is there: %s", written())
	}
}
