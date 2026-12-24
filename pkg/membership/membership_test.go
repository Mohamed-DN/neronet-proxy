package membership

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/sigbundle"
)

func hexKey(c string) string { return strings.Repeat(c, 64) }

const uuid = "0b5ab2a5-6d5a-4c39-8c1b-1f8f2a5c0d11"

func sample() *List {
	return &List{Organization: "org", Serial: 7, Devices: []Device{
		{NodeID: "server", PublicKeyHex: hexKey("a"), Addresses: []string{"100.64.0.1/32", "fd7a::1/128"}, Routes: []string{"10.1.0.0/16"}},
		{NodeID: "exit", PublicKeyHex: hexKey("b"), Addresses: []string{"100.64.0.2/32"}, Exit: true},
		{NodeID: "gateway", PublicKeyHex: hexKey("c"), Addresses: []string{"100.64.0.3/32"}, Gateway: true},
		{NodeID: "phone", PublicKeyHex: hexKey("d"), Addresses: []string{"100.64.0.4/32"}, Profile: true},
		{NodeID: "tablet", PublicKeyHex: hexKey("e"), Addresses: []string{"100.64.0.5/32"}, Profile: true, VLESSSHA256: VLESSHash(uuid)},
	}}
}

func peer(id, key string, allowed ...string) control.NetmapPeer {
	return control.NetmapPeer{NodeID: id, PublicKeyHex: hexKey(key), AllowedIPs: allowed}
}

func profile(p control.NetmapPeer, change func(*control.NetmapPeer)) control.NetmapPeer {
	p.Profile = true
	if change != nil {
		change(&p)
	}
	return p
}

// What an honest control plane sends passes unchanged, and each lie loses exactly itself.
func TestFilter(t *testing.T) {
	cases := map[string]struct {
		in   control.NetmapPeer
		want []string // the prefixes left; nil: the peer is gone
	}{
		"server and its subnet":     {peer("server", "a", "100.64.0.1/32", "fd7a::1/128", "10.1.0.0/16"), []string{"100.64.0.1/32", "fd7a::1/128", "10.1.0.0/16"}},
		"a part of its subnet":      {peer("server", "a", "10.1.2.0/24"), []string{"10.1.2.0/24"}},
		"more than its subnet":      {peer("server", "a", "100.64.0.1/32", "10.0.0.0/8"), []string{"100.64.0.1/32"}},
		"another device's address":  {peer("server", "a", "100.64.0.1/32", "100.64.0.2/32"), []string{"100.64.0.1/32"}},
		"the internet, not an exit": {peer("server", "a", "100.64.0.1/32", "0.0.0.0/0", "::/0"), []string{"100.64.0.1/32"}},
		"half the internet":         {peer("exit", "b", "0.0.0.0/1"), nil},
		"exit":                      {peer("exit", "b", "100.64.0.2/32", "0.0.0.0/0", "::/0"), []string{"100.64.0.2/32", "0.0.0.0/0", "::/0"}},
		"gateway with its phone":    {peer("gateway", "c", "100.64.0.3/32", "100.64.0.4/32"), []string{"100.64.0.3/32", "100.64.0.4/32"}},
		"gateway with a server":     {peer("gateway", "c", "100.64.0.1/32"), nil},
		"unknown device":            {peer("intruder", "f", "100.64.0.9/32"), nil},
		"known id, new key":         {peer("server", "f", "100.64.0.1/32"), nil},
		"known key, other id":       {peer("intruder", "a", "100.64.0.1/32"), nil},
		"upper case key":            {control.NetmapPeer{NodeID: "server", PublicKeyHex: strings.ToUpper(hexKey("a")), AllowedIPs: []string{"100.64.0.1/32"}}, []string{"100.64.0.1/32"}},
		"not a prefix":              {peer("server", "a", "100.64.0.1/32", "nonsense"), []string{"100.64.0.1/32"}},
		"phone":                     {profile(peer("phone", "d", "100.64.0.4/32"), nil), []string{"100.64.0.4/32"}},
		"phone passed off as mesh":  {peer("phone", "d", "100.64.0.4/32"), nil},
		"tablet":                    {profile(peer("tablet", "e", "100.64.0.5/32"), func(p *control.NetmapPeer) { p.VlessUUID = strings.ToUpper(uuid) }), []string{"100.64.0.5/32"}},
		"tablet with a stolen id":   {profile(peer("tablet", "e", "100.64.0.5/32"), func(p *control.NetmapPeer) { p.VlessUUID = "11111111-6d5a-4c39-8c1b-1f8f2a5c0d11" }), nil},
		"phone made a VLESS device": {profile(peer("phone", "d", "100.64.0.4/32"), func(p *control.NetmapPeer) { p.VlessUUID = uuid }), nil},
	}
	for name, c := range cases {
		doc := &control.NetmapResponse{Peers: []control.NetmapPeer{c.in}}
		before, _ := json.Marshal(doc)
		got, refused := sample().Filter(doc)
		if after, _ := json.Marshal(doc); string(after) != string(before) {
			t.Errorf("%s: the document that arrived was changed", name)
		}
		var left []string
		if len(got.Peers) == 1 {
			left = got.Peers[0].AllowedIPs
		}
		if !reflect.DeepEqual(left, c.want) {
			t.Errorf("%s: left %v, want %v", name, left, c.want)
		}
		if honest := reflect.DeepEqual(c.in.AllowedIPs, c.want); honest != (len(refused) == 0) {
			t.Errorf("%s: refusals %v", name, refused)
		}
	}
}

func TestFilterHomeNetworks(t *testing.T) {
	doc := &control.NetmapResponse{Self: control.NetmapSelf{LANNetworks: []control.LANNetwork{{
		Network: "192.168.1.0/24", Mapped: "100.112.1.0/24",
		Clients: []control.LANClient{
			{NodeID: "phone", Addresses: []string{"100.64.0.4", "100.64.0.1"}},
			{NodeID: "intruder", Addresses: []string{"100.64.0.9"}},
		},
	}}}}
	before, _ := json.Marshal(doc)
	got, refused := sample().Filter(doc)
	if want := []control.LANClient{{NodeID: "phone", Addresses: []string{"100.64.0.4"}}}; !reflect.DeepEqual(got.Self.LANNetworks[0].Clients, want) || len(refused) != 2 {
		t.Errorf("clients %+v, refusals %v", got.Self.LANNetworks[0].Clients, refused)
	}
	if after, _ := json.Marshal(doc); string(after) != string(before) {
		t.Error("the document that arrived was changed")
	}
	if none, _ := (*List)(nil).Filter(doc); len(none.Self.LANNetworks[0].Clients) != 0 {
		t.Error("without a list somebody may use the home network")
	}
}

func TestFilterExits(t *testing.T) {
	leaves := func(via, id string) control.NetmapPeer {
		return profile(peer("phone", "d", "100.64.0.4/32"), func(p *control.NetmapPeer) { p.Exit = &control.NetmapExit{Via: via, NodeID: id} })
	}
	doc := &control.NetmapResponse{
		Peers: []control.NetmapPeer{leaves("mesh", "exit"), leaves("mesh", "server"), leaves("mesh", "intruder"), leaves("self", "gateway")},
		ExitClients: []control.ExitClient{
			{NodeID: "phone", AllowedIPs: []string{"100.64.0.4/32", "100.64.0.1/32"}},
			{NodeID: "intruder", AllowedIPs: []string{"100.64.0.9/32"}},
		},
	}
	got, _ := sample().Filter(doc)
	var exits []bool
	for _, p := range got.Peers {
		exits = append(exits, p.Exit != nil)
	}
	if !reflect.DeepEqual(exits, []bool{true, false, false, true}) {
		t.Errorf("exits kept: %v", exits)
	}
	if want := []control.ExitClient{{NodeID: "phone", AllowedIPs: []string{"100.64.0.4/32"}}}; !reflect.DeepEqual(got.ExitClients, want) {
		t.Errorf("exit clients %+v", got.ExitClients)
	}
	if none, _ := (*List)(nil).Filter(doc); len(none.Peers)+len(none.ExitClients) != 0 {
		t.Error("without a list something was vouched for")
	}
}

func TestOnlyTheOwnersListForThisPurposeOpens(t *testing.T) {
	owner, _ := sigbundle.GenerateKey()
	other, _ := sigbundle.GenerateKey()
	trusted := []sigbundle.Signer{owner.Signer("owner")}
	good, err := Sign(owner, sample())
	if err != nil {
		t.Fatal(err)
	}
	got, err := Open(good, trusted)
	if err != nil || !reflect.DeepEqual(got, sample()) {
		t.Fatalf("got %+v, %v", got, err)
	}
	bundle := func(key *sigbundle.PrivateKey, context, payload string) []byte {
		b, err := key.Sign(context, []byte(payload))
		if err != nil {
			t.Fatal(err)
		}
		data, _ := json.Marshal(b)
		return data
	}
	forged, _ := Sign(other, sample())
	for name, data := range map[string][]byte{
		"another key":     forged,
		"another purpose": bundle(owner, "neronet/release-manifest/v1", `{"organization":"org","serial":7,"devices":[]}`),
		"unknown field":   bundle(owner, Context, `{"organization":"org","serial":7,"devices":[],"only_if":"x"}`),
		"no serial":       bundle(owner, Context, `{"organization":"org","devices":[]}`),
		"altered":         []byte(strings.Replace(string(good), "payload\":\"e", "payload\":\"f", 1)),
		"nothing":         nil,
	} {
		if _, err := Open(data, trusted); err == nil {
			t.Errorf("%s: opened", name)
		}
	}
}

func TestAListThatReadsTwoWaysIsRefused(t *testing.T) {
	for name, change := range map[string]func(*List){
		"id twice":         func(l *List) { l.Devices[1].NodeID = "server" },
		"key twice":        func(l *List) { l.Devices[1].PublicKeyHex = hexKey("a") },
		"address twice":    func(l *List) { l.Devices[1].Addresses = []string{"100.64.0.1/32"} },
		"address range":    func(l *List) { l.Devices[1].Addresses = []string{"100.64.0.0/24"} },
		"bits outside":     func(l *List) { l.Devices[0].Routes = []string{"10.1.2.3/16"} },
		"internet a route": func(l *List) { l.Devices[0].Routes = []string{"0.0.0.0/0"} },
		"upper case key":   func(l *List) { l.Devices[0].PublicKeyHex = hexKey("A") },
		"no organization":  func(l *List) { l.Organization = "" },
	} {
		l := sample()
		change(l)
		if l.Check() == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	if err := sample().Check(); err != nil {
		t.Error(err)
	}
}

func TestLoadTrusted(t *testing.T) {
	key, _ := sigbundle.GenerateKey()
	one, _ := json.Marshal(key.Signer("owner"))
	for content, want := range map[string]int{string(one): 1, "[" + string(one) + "," + string(one) + "]": 2, "[]": 0, "{}": 0, "": 0} {
		path := filepath.Join(t.TempDir(), "keys.json")
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		got, err := LoadTrusted(path)
		if len(got) != want || (err == nil) != (want > 0) {
			t.Errorf("%.20q: %d keys, %v", content, len(got), err)
		}
	}
}

func TestVLESSHashIsTheConsoles(t *testing.T) {
	// The same value as in console/backend/tests/signed_device_list.test.js.
	if got := VLESSHash(uuid); got != "1e9ae5ebbd8722fdfb7fab756620d9c2a85004161651124711997bfad510f771" {
		t.Fatal(got)
	}
}

// A service that asks whose an address is must not be told of a device the owner did not sign.
func TestFilterIdentities(t *testing.T) {
	id := func(node, key, address, via string) control.NetmapIdentity {
		return control.NetmapIdentity{NodeID: node, PublicKeyHex: hexKey(key), Addresses: []string{address}, Via: via, PersonID: "p"}
	}
	for name, c := range map[string]struct {
		in   control.NetmapIdentity
		kept bool
	}{
		"server":                       {id("server", "a", "100.64.0.1", ""), true},
		"phone behind its gateway":     {id("phone", "d", "100.64.0.4", "gateway"), true},
		"phone behind a server":        {id("phone", "d", "100.64.0.4", "server"), false},
		"server behind a gateway":      {id("server", "a", "100.64.0.1", "gateway"), false},
		"unknown device":               {id("intruder", "f", "100.64.0.9", ""), false},
		"another key":                  {id("server", "f", "100.64.0.1", ""), false},
		"another device's address":     {id("server", "a", "100.64.0.2", ""), false},
		"something that is no address": {id("server", "a", "x", ""), false},
	} {
		got, refused := sample().Filter(&control.NetmapResponse{Identities: []control.NetmapIdentity{c.in}})
		if kept := len(got.Identities) == 1; kept != c.kept || kept != (len(refused) == 0) {
			t.Errorf("%s: kept %v, refused %q", name, kept, refused)
		}
	}
}

func TestRoutesThatWouldTakeInEverythingAreRefused(t *testing.T) {
	for route, fine := range map[string]bool{
		"10.0.0.0/8": true, "192.168.1.0/24": true, "fd00:1234::/32": true, "2001:db8::/32": true,
		"0.0.0.0/1": false, "128.0.0.0/1": false, "8000::/1": false, "100.64.0.0/10": false, "100.64.0.7/32": false,
		"100.0.0.0/8": false, "fd7a:115c:a1e0::/64": false,
		// The range of a home network (ADR 0061).
		"100.112.1.0/24": true, "100.127.0.0/16": true, "100.112.0.0/12": false, "100.112.0.0/15": false, "100.111.1.0/24": false,
	} {
		l := sample()
		l.Devices[0].Routes = []string{route}
		if err := l.Check(); (err == nil) != fine {
			t.Errorf("%s: %v", route, err)
		}
	}
}

func TestRefusalsCannotForgeALogLine(t *testing.T) {
	doc := &control.NetmapResponse{Peers: []control.NetmapPeer{peer("x\nSigned device list 9 in force", "f", "100.64.0.9/32"),
		peer("server", "a", "1\n2")},
		DNS: &control.DNSConfig{Services: []control.ServiceName{{Name: "x\ny", At: "::ffff:100.64.0.1%x\ny"}}}}
	_, refused := sample().Filter(doc)
	if all := strings.Join(refused, ""); len(refused) != 3 || strings.Contains(all, "\n") {
		t.Fatalf("%q", refused)
	}
}

func TestAHomeNetworkIsSignedForEachDeviceThatCarriesIt(t *testing.T) {
	l := sample()
	for i := range 2 {
		l.Devices[i].Routes = []string{"100.112.1.0/24"}
	}
	if err := l.Check(); err != nil {
		t.Fatal(err)
	}
	got, refused := l.Filter(&control.NetmapResponse{Peers: []control.NetmapPeer{
		peer("server", "a", "100.64.0.1/32", "100.112.1.0/24"), peer("gateway", "c", "100.64.0.3/32", "100.112.1.0/24"),
	}})
	if len(got.Peers[0].AllowedIPs) != 2 || len(got.Peers[1].AllowedIPs) != 1 || len(refused) != 1 {
		t.Errorf("%+v, refused %v", got.Peers, refused)
	}
	// Another home is fine; one that takes in a part of the first would receive its traffic.
	for route, fine := range map[string]bool{"100.112.2.0/24": true, "100.112.0.0/16": false, "100.112.1.128/25": false} {
		l.Devices[2].Routes = []string{route}
		if err := l.Check(); (err == nil) != fine {
			t.Errorf("a home of %s beside one of 100.112.1.0/24: %v", route, err)
		}
	}
	l.Devices[2].Routes = nil
	l.Devices[4].Addresses = []string{"100.112.1.9/32"}
	if l.Check() == nil {
		t.Error("a home network that covers a device was accepted")
	}
}

func TestPagesAreSignedAsAWhole(t *testing.T) {
	l := sample()
	l.Devices[0].Pages = []Page{{Name: "photos.home.example.org", At: "100.127.0.1", Scheme: "https", Address: "10.1.0.5:8443", Keys: []string{hexKey("1")}}}
	if err := l.Check(); err != nil {
		t.Fatal(err)
	}
	page := func(change func(*control.DoorPage)) control.DoorPage {
		p := control.DoorPage{ID: "svc", Name: "photos.home.example.org", Scheme: "https", Address: "10.1.0.5:8443", Keys: []string{hexKey("1")}}
		if change != nil {
			change(&p)
		}
		return p
	}
	lies := []control.DoorPage{
		page(func(p *control.DoorPage) { p.Name = "notes.home.example.org" }),
		page(func(p *control.DoorPage) { p.Address = "127.0.0.1:8443" }),
		page(func(p *control.DoorPage) { p.Scheme = "http" }),
		page(func(p *control.DoorPage) { p.Keys = []string{hexKey("2")} }),
		page(func(p *control.DoorPage) { p.Keys = append(p.Keys, hexKey("2")) }),
		page(func(p *control.DoorPage) { p.Keys = nil }),
		page(func(p *control.DoorPage) { p.OtherOrigins = true }),
	}
	got, refused := l.Pages(strings.ToUpper(hexKey("a")), append([]control.DoorPage{page(nil)}, lies...))
	if got[0].Unsigned || len(refused) != len(lies) {
		t.Errorf("refused: %q", refused)
	}
	for _, p := range got[1:] {
		if !p.Unsigned {
			t.Errorf("%+v passes", p)
		}
	}
	// The page belongs to the device it was signed for.
	for _, who := range []struct {
		l   *List
		key string
	}{{l, hexKey("b")}, {l, hexKey("f")}, {nil, hexKey("a")}} {
		if got, _ := who.l.Pages(who.key, []control.DoorPage{page(nil)}); !got[0].Unsigned {
			t.Error("another device, or one without a list, opens the page")
		}
	}

	name := control.ServiceName{Name: "Photos.home.example.org.", Address: "100.64.0.1", Port: 8443, At: "100.127.0.1", AtPort: 443, Page: "svc"}
	other := control.ServiceName{Name: "nas.home.example.org", Address: "100.64.0.1", Port: 445}
	for what, change := range map[string]func(*control.ServiceName){
		"":                     func(*control.ServiceName) {},
		"another address":      func(s *control.ServiceName) { s.At = "100.127.0.2" },
		"another port":         func(s *control.ServiceName) { s.AtPort = 8443 },
		"the program directly": func(s *control.ServiceName) { s.Page = "" },
		"another device":       func(s *control.ServiceName) { s.Address = "100.64.0.2" },
		"nobody":               func(s *control.ServiceName) { s.Address = "" },
		"a page, called other": func(s *control.ServiceName) { s.Name = "zzz.home.example.org" },
		"the device":           func(s *control.ServiceName) { s.At, s.AtPort, s.Page = "", 0, "" },
	} {
		s := name
		change(&s)
		doc := &control.NetmapResponse{DNS: &control.DNSConfig{Services: []control.ServiceName{s, other}}}
		out, _ := l.Filter(doc)
		if want := map[bool]int{true: 2, false: 1}[what == ""]; len(out.DNS.Services) != want || out.DNS.Services[want-1] != other {
			t.Errorf("a name that leads to %q: %+v", what, out.DNS.Services)
		}
		if len(doc.DNS.Services) != 2 {
			t.Error("the document that arrived was changed")
		}
	}

	for what, change := range map[string]func(*Page){
		"no name": func(p *Page) { p.Name = "" }, "capitals": func(p *Page) { p.Name = "Photos.example.org" },
		"no address": func(p *Page) { p.At = "" }, "no program": func(p *Page) { p.Address = "nas" },
		"no scheme": func(p *Page) { p.Scheme = "ftp" }, "a bad key": func(p *Page) { p.Keys = []string{"x"} },
	} {
		bad := sample()
		p := l.Devices[0].Pages[0]
		change(&p)
		bad.Devices[0].Pages = []Page{p}
		if bad.Check() == nil {
			t.Errorf("a page with %s was taken", what)
		}
	}
	twice := sample()
	twice.Devices[0].Pages, twice.Devices[1].Pages = l.Devices[0].Pages, l.Devices[0].Pages
	if twice.Check() == nil {
		t.Error("two devices have the same page")
	}
}

// A service answers at a home address only where the list has that for its device: by itself, or by the network around it.
func TestAHomeAddressIsSignedWithItsDevice(t *testing.T) {
	l := sample()
	l.Devices[1].Homes = []Home{{"192.168.1.178:445", 4451}, {"10.1.0.9:80", 4453}}
	if err := l.Check(); err != nil {
		t.Fatal(err)
	}
	var none *List
	for _, c := range []struct {
		list         *List
		device, home string
		kept         bool
	}{
		{l, "100.64.0.2", "192.168.1.178:445", true},
		{l, "100.64.0.1", "192.168.1.178:445", false},
		{l, "100.64.0.2", "192.168.1.178:446", false},
		{l, "100.64.0.2", "192.168.1.179:445", false},
		{l, "", "192.168.1.178:445", false},
		{l, "100.64.0.9", "192.168.1.178:445", false},
		{l, "100.64.0.2", "[::ffff:192.168.1.178]:445", false},
		{l, "100.64.0.2", "192.168.1.178", false},
		// Server carries 10.1.0.0/16, and one address there was signed for another device.
		{l, "100.64.0.1", "10.1.0.5:445", true},
		{l, "100.64.0.2", "10.1.0.5:445", false},
		{l, "100.64.0.2", "10.1.0.9:80", true},
		{l, "100.64.0.1", "10.1.0.9:80", false},
		{sample(), "100.64.0.2", "192.168.1.178:445", false},
		{none, "100.64.0.2", "192.168.1.178:445", false},
	} {
		port := uint16(4451)
		if c.home == "10.1.0.9:80" {
			port = 4453
		}
		s := control.ServiceName{Name: "files.home.example.org", Address: c.device, Port: port, At: "100.127.0.9", AtPort: 445, Home: c.home}
		plain := control.ServiceName{Name: "notes.home.example.org", Address: "100.64.0.2", Port: 80}
		doc := &control.NetmapResponse{DNS: &control.DNSConfig{Services: []control.ServiceName{s, plain}}}
		out, refused := c.list.Filter(doc)
		want := s
		if !c.kept {
			want.Home = ""
		}
		if !reflect.DeepEqual(out.DNS.Services, []control.ServiceName{want, plain}) || (len(refused) == 0) != c.kept {
			t.Errorf("%s for %q: %+v, %q", c.home, c.device, out.DNS.Services, refused)
		}
		if doc.DNS.Services[0].Home != c.home {
			t.Error("the document that arrived was changed")
		}
	}
	other := control.ServiceName{Name: "files.home.example.org", Address: "100.64.0.2", Port: 4452, Home: "192.168.1.178:445"}
	out, refused := l.Filter(&control.NetmapResponse{DNS: &control.DNSConfig{Services: []control.ServiceName{other}}})
	if out.DNS.Services[0].Home != "" || len(refused) != 1 {
		t.Errorf("behind another port of the device: %+v, %q", out.DNS.Services, refused)
	}
	for _, wrong := range []string{"", "192.168.1.178", "192.168.1.178:0", "192.0.2.1:445", "100.64.0.1:445", "[fd00::1]:445",
		"[::ffff:192.168.1.178]:445", "192.168.1.178:0445", "192.168.1.178:445"} {
		l := sample()
		l.Devices[0].Homes, l.Devices[1].Homes = []Home{{"192.168.1.178:445", 4451}}, []Home{{wrong, 4451}}
		if l.Check() == nil {
			t.Errorf("a list with the home address %q was accepted", wrong)
		}
	}
	l = sample()
	l.Devices[0].Homes = []Home{{At: "192.168.1.178:445"}}
	if l.Check() == nil {
		t.Error("a home address without a port of the device was accepted")
	}
	l.Devices[0].Homes = []Home{{"192.168.1.178:445", 4451}, {"192.168.1.179:445", 4451}}
	if l.Check() == nil {
		t.Error("two home addresses behind one port of a device were accepted")
	}
	l.Devices[0].Homes, l.Devices[1].Homes = l.Devices[0].Homes[:1], l.Devices[0].Homes[1:]
	if err := l.Check(); err != nil {
		t.Errorf("the same port of two devices: %v", err)
	}
}

// A port that the owner signed for one thing at home opens no other. Ports that are not on the list are as before.
func TestASignedPortLeadsToItsThing(t *testing.T) {
	l := sample()
	l.Devices[0].Homes = []Home{{"192.168.1.178:445", 4451}}
	signed, other := control.LANShare{Port: 4451, Host: "192.168.1.178", HostPort: 445}, control.LANShare{Port: 6310, Host: "192.168.1.50", HostPort: 631}
	var none *List
	for _, c := range []struct {
		list  *List
		key   string
		share control.LANShare
		kept  bool
	}{
		{l, "a", signed, true},
		{l, "A", control.LANShare{Port: 4451, Host: "192.168.1.179", HostPort: 445}, false},
		{l, "a", control.LANShare{Port: 4451, Host: "192.168.1.178", HostPort: 446}, false},
		{l, "b", control.LANShare{Port: 4451, Host: "192.168.1.179", HostPort: 445}, true},
		{sample(), "a", signed, true},
		{none, "a", signed, true},
	} {
		in := []control.LANShare{other, c.share}
		out, refused := c.list.Shares(hexKey(c.key), in)
		if (len(out) == 2) != c.kept || (len(refused) == 0) != c.kept || out[0] != other || in[1] != c.share {
			t.Errorf("%+v: %+v, %q", c.share, out, refused)
		}
	}
}

// Whatever else is on the list, no service is at an address of its devices or of the networks they carry.
func TestNoServiceIsAtAnAddressOfTheList(t *testing.T) {
	service := func(at string) control.ServiceName {
		return control.ServiceName{Name: "notes.home.example.org", Address: "100.64.0.2", Port: 445, At: at, AtPort: 445}
	}
	for what, l := range map[string]*List{"with pages": sample(), "without": sample()} {
		if what == "with pages" {
			l.Devices[0].Pages = []Page{{Name: "photos.home.example.org", At: "100.127.0.1", Scheme: "https", Address: "10.1.0.5:8443", Keys: []string{hexKey("1")}}}
		}
		for at, kept := range map[string]bool{
			"": true, "100.127.0.9": true, "fd7a::9": true, "10.2.0.5": true,
			"10.1.0.5": false, "::ffff:10.1.0.5": false, "100.64.0.1": false, "100.64.0.4": false, "fd7a::1": false,
		} {
			doc := &control.NetmapResponse{DNS: &control.DNSConfig{MagicDNS: true, Services: []control.ServiceName{service(at), service("")}}}
			out, refused := l.Filter(doc)
			if (len(out.DNS.Services) == 2) != kept || (len(refused) == 0) != kept || !out.DNS.MagicDNS {
				t.Errorf("%s, a service at %q: %+v, %q", what, at, out.DNS.Services, refused)
			}
			if len(doc.DNS.Services) != 2 {
				t.Error("the document that arrived was changed")
			}
		}
	}
	var none *List
	doc := &control.NetmapResponse{DNS: &control.DNSConfig{Services: []control.ServiceName{service("100.64.0.1")}}}
	if out, _ := none.Filter(doc); len(out.DNS.Services) != 1 {
		t.Error("a node without a list lost a service")
	}
}
