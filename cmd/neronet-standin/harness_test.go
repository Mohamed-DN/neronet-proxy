package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"regexp"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/standin"
)

func seeded(b byte) ed25519.PrivateKey { return ed25519.NewKeyFromSeed(bytes.Repeat([]byte{b}, 32)) }

var (
	homeKey, ownKey, judgeKey = seeded(1), seeded(2), seeded(3)
	home, own, judge          = standin.PublicKey(homeKey), standin.PublicKey(ownKey), standin.PublicKey(judgeKey)
)

func nodeKey(i int) string  { return fmt.Sprintf("%064x", 0xa000+i) }
func nodeID(i int) string   { return fmt.Sprintf("node-%d", i) }
func nodeCred(i int) string { return "nso1_" + sum(fmt.Sprint("credential ", i)) }
func code(i int) string     { return fmt.Sprintf("%024d", i) }

func sum(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:])
}

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

// bench is a stand-in with a clock that the test moves, and the parts of home and the judge.
type bench struct {
	*testing.T
	*server
	api     *api
	handler http.Handler
	dir     string
	moved   atomic.Int64
	counter int64

	judgeNetwork, judgePeople string // the judge's halves
	ownNetwork, ownPeople     string
	nodes                     int
	without                   map[int]bool // nodes that home left out
	rules                     bool         // each peer with a rule in both directions
	unnamed                   bool         // node 3 is Bruno's, and home does not show it
	others                    []string     // what node 1 knows besides its peers
}

func newBench(t *testing.T) *bench { return benchIn(t, t.TempDir()) }

func benchIn(t *testing.T, dir string) *bench {
	b := &bench{T: t, dir: dir, nodes: 4, without: map[int]bool{},
		judgeNetwork: standin.NewShare(), judgePeople: standin.NewShare(), ownNetwork: standin.NewShare(), ownPeople: standin.NewShare()}
	b.start()
	return b
}

func (b *bench) clock() moment {
	now := time.Now().Add(time.Duration(b.moved.Load()))
	return moment{steady: now, wall: now.Round(0)}
}

func (b *bench) wait(d time.Duration) { b.moved.Add(int64(d)) }

// start is a start of the program, or a new one after a power cut.
func (b *bench) start() {
	b.Helper()
	s, err := newServer(ownKey, home, judge, newStore(b.dir), b.clock, func(f string, v ...any) { b.Logf(f, v...) })
	if err != nil {
		b.Fatal(err)
	}
	b.server, b.api = s, newAPI(s)
	b.handler = b.api.handler()
}

func (b *bench) state(i int) *standin.Envelope {
	st := &standin.NodeState{NodeID: nodeID(i), Number: 7, MadeAt: b.clock().unix(), BackupDays: 30, ACL: &acl.CompiledPeerPolicy{NodeID: nodeID(i)}}
	for j := range b.nodes {
		// Node 3 is known to nobody and knows nobody.
		if j != i && !b.without[j] && i != 3 && j != 3 {
			st.Peers = append(st.Peers, standin.StatePeer{PublicKey: nodeKey(j), Overlay: []string{fmt.Sprintf("100.64.%d.%d/32", j/256, j%256)}})
		}
	}
	if b.rules {
		for j := range b.nodes {
			rule := acl.CompiledFilterRule{AllowedPeerVIP: net.IPv4(100, 64, byte(j/256), byte(j)), Protocol: acl.ProtocolTCP, PortRanges: []acl.PortRange{{Start: 443, End: 443}}, Action: acl.ActionAccept}
			st.ACL.InboundRules, st.ACL.OutboundRules = append(st.ACL.InboundRules, rule), append(st.ACL.OutboundRules, rule)
		}
	}
	return must(standin.Sign(homeKey, standin.TypeNodeState, st))
}

func (b *bench) networkBox() *standin.NetworkBox {
	n := &standin.NetworkBox{}
	for i := range b.nodes {
		if !b.without[i] {
			row := standin.BoxNode{NodeID: nodeID(i), PublicKey: nodeKey(i), CredentialSHA256: sum(nodeCred(i)), State: b.state(i)}
			if i == 1 {
				row.Others = b.others
			}
			n.Nodes = append(n.Nodes, row)
		}
	}
	return n
}

// peopleBox: Ada has nodes 0 and 1, Bruno node 2, node 3 is nobody's. Codes 1 and 2 are Ada's, 3 is Bruno's.
func (b *bench) peopleBox() *standin.PeopleBox {
	ada, bruno := "ada", "bruno"
	p := &standin.PeopleBox{People: []standin.BoxPerson{{ID: ada, Name: "Ada"}, {ID: bruno, Name: "Bruno <b>"}},
		Codes: []standin.BoxCodes{{Person: ada, SHA256: []string{sum(code(1)), sum(code(2))}}, {Person: bruno, SHA256: []string{sum(code(3))}}}}
	for i := range b.nodes {
		d := standin.BoxDevice{PublicKey: nodeKey(i), Name: fmt.Sprintf("Device %d", i), Person: &ada}
		if i == 2 {
			d.Person = &bruno
		}
		if i >= 3 {
			d.Person = nil
		}
		if i == 3 && b.unnamed {
			p.People[1].Keys = []string{nodeKey(3)}
			continue
		}
		if !b.without[i] {
			p.Devices = append(p.Devices, d)
		}
	}
	return p
}

func (b *bench) boxBody(number uint64, change func(*box)) []byte {
	x := &box{}
	x.Number, x.MadeAt, x.BackupDays = number, b.clock().unix(), 30
	x.ShareNetwork, x.SharePeople = b.ownNetwork, b.ownPeople
	x.Network = must(standin.SealPart(standin.KindNetwork, number, b.judgeNetwork, b.ownNetwork, b.networkBox()))
	x.People = must(standin.SealPart(standin.KindPeople, number, b.judgePeople, b.ownPeople, b.peopleBox()))
	x.RelayKeys = []string{}
	for i := range b.nodes {
		if !b.without[i] {
			x.RelayKeys = append(x.RelayKeys, nodeKey(i))
		}
	}
	if change != nil {
		change(x)
	}
	return must(json.Marshal(must(standin.Sign(homeKey, standin.TypeBox, x))))
}

func (b *bench) put(number uint64, change func(*box)) int {
	return b.send("PUT", "/v1/box", b.boxBody(number, change), nil).Code
}

func (b *bench) send(method, path string, body []byte, header http.Header) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, "https://standin.example"+path, bytes.NewReader(body))
	for k, v := range header {
		r.Header[k] = v
	}
	if from := header.Get("Test-From"); from != "" {
		r.RemoteAddr = from
	}
	w := httptest.NewRecorder()
	b.handler.ServeHTTP(w, r)
	return w
}

func (b *bench) grant(number uint64, kind standin.Kind, minutes int) *standin.Grant {
	now := b.clock().unix()
	g := &standin.Grant{Number: number, Kind: kind, ServerKey: own, IssuedAt: now, NotAfter: now + int64(minutes)*60}
	if kind == standin.KindHome {
		g.ServerKey, g.NotAfter = home, 0
	}
	return g
}

func (b *bench) word(g *standin.Grant) word {
	w := word{Phase: "survival", Number: g.Number, Grant: must(standin.Sign(judgeKey, standin.TypeGrant, g))}
	if g.Kind != standin.KindHome {
		w.ShareNetwork = b.judgeNetwork
	}
	if g.Kind == standin.KindPeople {
		w.SharePeople = b.judgePeople
	}
	return w
}

// give lets the judge speak.
func (b *bench) give(number uint64, kind standin.Kind) { b.take(b.word(b.grant(number, kind, 60))) }

func (b *bench) runs() (standin.Kind, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if r := b.standsIn(); r != nil {
		return r.kind, true
	}
	return "", false
}

func (b *bench) beatRaw(i int, credential string) *httptest.ResponseRecorder {
	q := standin.BeatRequest{NodeID: nodeID(i), Nonce: strings.Repeat("0f", 16), Endpoints: []string{fmt.Sprintf("192.0.2.%d:51820", i+1), "127.0.0.1:1", "nonsense"},
		RelayHomes: []string{"relay-1", "<script>"}}
	return b.send("POST", "/v1/beat", must(json.Marshal(q)), http.Header{"Authorization": {"Bearer " + credential}})
}

// beat asks as a device does, and checks the answer as a device does.
func (b *bench) beat(i int) (int, *standin.Beat, *standin.List) {
	b.Helper()
	w := b.beatRaw(i, nodeCred(i))
	if w.Code != http.StatusOK {
		if w.Body.Len() != 0 {
			b.Fatalf("a refusal says %q", w.Body)
		}
		return w.Code, nil, nil
	}
	var e standin.Envelope
	beat, list, grant, state := &standin.Beat{}, &standin.List{}, &standin.Grant{}, &standin.NodeState{}
	if err := json.Unmarshal(w.Body.Bytes(), &e); err != nil {
		b.Fatal(err)
	}
	for _, err := range []error{standin.Open(own, standin.TypeBeat, &e, beat), standin.Open(judge, standin.TypeGrant, beat.Grant, grant),
		standin.Open(home, standin.TypeNodeState, beat.State, state), standin.Open(own, standin.TypeList, beat.List, list)} {
		if err != nil {
			b.Fatal(err)
		}
	}
	if beat.Nonce != strings.Repeat("0f", 16) || beat.NodeID != nodeID(i) || state.NodeID != nodeID(i) || list.Number != grant.Number {
		b.Fatalf("another answer than asked for: %+v", beat)
	}
	return w.Code, beat, list
}

func (b *bench) homeAsks(body string) (int, *listAnswer) {
	b.Helper()
	e := must(standin.Sign(homeKey, standin.TypeStandInRequest, json.RawMessage(body)))
	w := b.send("POST", "/v1/list", must(json.Marshal(e)), nil)
	var out listAnswer
	if w.Code == http.StatusOK {
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			b.Fatal(err)
		}
	}
	return w.Code, &out
}

func (b *bench) readList() (*listAnswer, *standin.List) {
	b.Helper()
	b.counter++
	status, out := b.homeAsks(fmt.Sprintf(`{"counter":%d,"want":"list"}`, b.counter))
	if status != 200 {
		b.Fatalf("home gets %d", status)
	}
	if out.List == nil {
		return out, nil
	}
	l := &standin.List{}
	if err := standin.Open(own, standin.TypeList, out.List, l); err != nil {
		b.Fatal(err)
	}
	return out, l
}

// browser is a person at the page.
type browser struct {
	*bench
	from, language, token string
	page                  string
	header                http.Header
}

func (b *bench) browser() *browser {
	return &browser{bench: b, from: "198.51.100.7:1000", language: "it-IT,it;q=0.9,en;q=0.8"}
}

func (w *browser) do(method, path string, form url.Values) int {
	h := http.Header{"Accept-Language": {w.language}, "Test-From": {w.from}}
	if method == "POST" {
		h.Set("Content-Type", "application/x-www-form-urlencoded")
		h.Set("Origin", "https://standin.example")
		h.Set("Sec-Fetch-Site", "same-origin")
	}
	if w.token != "" {
		h.Set("Cookie", cookieName+"="+w.token)
	}
	for k, v := range w.header {
		h[k] = v
	}
	out := w.send(method, path, []byte(form.Encode()), h)
	for _, c := range out.Result().Cookies() {
		if c.Name == cookieName {
			w.token = c.Value
			if !c.Secure || !c.HttpOnly || c.SameSite != http.SameSiteStrictMode || c.Path != "/" {
				w.Errorf("cookie %v", c)
			}
		}
	}
	w.page = out.Body.String()
	if out.Header().Get("Content-Type") != "" && out.Code != http.StatusSeeOther && !strings.HasPrefix(out.Header().Get("Content-Security-Policy"), "default-src 'none'") {
		w.Errorf("%s %s without a content policy", method, path)
	}
	return out.Code
}

var formField = regexp.MustCompile(`name="form" value="([0-9a-f]+)"`)

func (w *browser) signIn(code string) int {
	return w.do("POST", "/sign-in", url.Values{"code": {code}})
}

// block goes the whole way: the question first, then the button.
func (w *browser) block(kind, id string) int {
	if status := w.do("GET", "/block?"+url.Values{"kind": {kind}, "id": {id}}.Encode(), nil); status != 200 {
		return status
	}
	form := formField.FindStringSubmatch(w.page)
	if form == nil {
		w.Fatalf("no form in %s", w.page)
	}
	return w.do("POST", "/block", url.Values{"kind": {kind}, "id": {id}, "form": {form[1]}})
}

func fileMode(t *testing.T, path string) os.FileMode {
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return info.Mode().Perm()
}
