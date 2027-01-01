package standin

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sovereign/proxy/v4/pkg/acl"
)

var update = flag.Bool("update", false, "write testdata/vectors.json anew")

const (
	number  = 12
	issued  = 1767225600
	boxNo   = 7
	theNode = "node-1"
)

func testKey(b byte) ed25519.PrivateKey { return ed25519.NewKeyFromSeed(bytes.Repeat([]byte{b}, 32)) }

var home, standInKey, judge = testKey(1), testKey(2), testKey(3)

func hexOf(b byte) string { return strings.Repeat(hex.EncodeToString([]byte{b}), 32) }

type envelopeVector struct {
	Name      string `json:"name"`
	Type      Type   `json:"type"`
	Signer    string `json:"signer"`
	Payload   string `json:"payload"`
	SignedHex string `json:"signed_hex"`
	// Envelope is Payload signed for Type.
	Envelope *Envelope `json:"envelope"`
}

type refusedVector struct {
	Why      string    `json:"why"`
	Type     Type      `json:"type"`
	Signer   string    `json:"signer"`
	Envelope *Envelope `json:"envelope"`
}

type boxVector struct {
	Part         Kind   `json:"part"`
	Number       uint64 `json:"number"`
	ShareJudge   string `json:"share_judge"`
	ShareStandIn string `json:"share_standin"`
	KeyHex       string `json:"key_hex"`
	NonceHex     string `json:"nonce_hex"`
	Additional   string `json:"additional_data"`
	Plain        string `json:"plain"`
	Sealed       string `json:"sealed"`
}

type vectors struct {
	Note string `json:"note"`
	Keys map[string]struct {
		Seed   string `json:"seed"`
		Public string `json:"public"`
	} `json:"keys"`
	Envelopes []envelopeVector `json:"envelopes"`
	Refused   []refusedVector  `json:"refused"`
	Boxes     []boxVector      `json:"boxes"`
}

func policy() *acl.CompiledPeerPolicy {
	rules := []acl.CompiledFilterRule{{AllowedPeerVIP: net.ParseIP("100.64.0.2"), Protocol: acl.ProtocolTCP,
		PortRanges: []acl.PortRange{{Start: 443, End: 443}}, Action: acl.ActionAccept}}
	return &acl.CompiledPeerPolicy{NodeID: theNode, OverlayIPv4: net.ParseIP("100.64.0.1"), InboundRules: rules, OutboundRules: rules, Epoch: 5}
}

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

func grantOf(kind Kind) *Grant {
	g := &Grant{Number: number, Kind: kind, ServerKey: PublicKey(standInKey), IssuedAt: issued, NotAfter: issued + 3600}
	if kind == KindHome {
		g.Number, g.ServerKey, g.NotAfter = number+1, PublicKey(home), 0
	}
	return g
}

func theState() *NodeState {
	return &NodeState{NodeID: theNode, Number: 100, MadeAt: issued - 600, BackupDays: 30, ACL: policy(),
		Peers: []StatePeer{{PublicKey: hexOf(0xaa), Overlay: []string{"100.64.0.2/32", "fd7a:115c:a1e0::2/128"}}}}
}

func theList() *List {
	return &List{Number: number, Last: 2, Complete: true, Entries: []Entry{
		{N: 1, Kind: EntryDevice, ID: hexOf(0xbb), Devices: []string{hexOf(0xbb)}, At: issued + 60},
		{N: 2, Kind: EntryPerson, ID: "user-7", Devices: []string{hexOf(0xcc), hexOf(0xdd)}, At: issued + 120},
	}}
}

func theBeat() *Beat {
	return &Beat{Nonce: strings.Repeat("0f", 16), NodeID: theNode, At: issued + 130,
		Grant: must(Sign(judge, TypeGrant, grantOf(KindPeople))), State: must(Sign(home, TypeNodeState, theState())),
		List: must(Sign(standInKey, TypeList, theList())),
		Live: []Live{{PublicKey: hexOf(0xaa), Endpoints: []string{"192.0.2.7:51820"}, RelayHomes: []string{"relay-1"}}}}
}

func theBox() *Box {
	return &Box{Number: boxNo, MadeAt: issued, Network: "c2VhbGVk", People: "c2VhbGVk", RelayKeys: []string{hexOf(0xaa)},
		BackupDays: 30, SurvivalNumber: number, ShareNetwork: hexOf(0x22), SharePeople: hexOf(0x44)}
}

func makeVectors() *vectors {
	v := &vectors{Note: "Made by `go test ./pkg/standin -update`. The keys are for this file alone."}
	v.Keys = map[string]struct {
		Seed   string `json:"seed"`
		Public string `json:"public"`
	}{}
	names := map[string]ed25519.PrivateKey{"home": home, "standin": standInKey, "judge": judge}
	for name, key := range names {
		entry := v.Keys[name]
		entry.Seed, entry.Public = hex.EncodeToString(key.Seed()), PublicKey(key)
		v.Keys[name] = entry
	}
	add := func(name, signer string, t Type, payload any) {
		raw := must(json.Marshal(payload))
		v.Envelopes = append(v.Envelopes, envelopeVector{Name: name, Type: t, Signer: signer, Payload: string(raw),
			SignedHex: hex.EncodeToString(signedBytes(t, raw)), Envelope: must(Sign(names[signer], t, payload))})
	}
	add("a grant for the network", "judge", TypeGrant, grantOf(KindNetwork))
	add("a grant for the people", "judge", TypeGrant, grantOf(KindPeople))
	add("home again", "judge", TypeGrant, grantOf(KindHome))
	add("the state of a node", "home", TypeNodeState, theState())
	add("a list", "standin", TypeList, theList())
	add("an empty list", "standin", TypeList, &List{Number: number, Entries: []Entry{}, Complete: true})
	add("a beat", "standin", TypeBeat, theBeat())
	add("a box", "home", TypeBox, theBox())
	add("a request of home to the judge", "home", TypeJudgeRequest, json.RawMessage(`{"from":"home","counter":1767225600000,"event":"hello","number":12,"read":null}`))
	add("a request of home to the stand-in", "home", TypeStandInRequest, json.RawMessage(`{"counter":1767225600000,"want":"list"}`))
	add("letters beyond ASCII", "home", TypeJudgeRequest, json.RawMessage(`{"from":"home","counter":1,"event":"è 東 <&>"}`))

	refuse := func(why, signer string, t Type, e *Envelope) {
		v.Refused = append(v.Refused, refusedVector{Why: why, Type: t, Signer: signer, Envelope: e})
	}
	grant := must(Sign(judge, TypeGrant, grantOf(KindNetwork)))
	refuse("signed by another", "home", TypeGrant, grant)
	refuse("signed for another purpose", "judge", TypeList, grant)
	refuse("another text under the signature", "judge", TypeGrant, &Envelope{must(Sign(judge, TypeGrant, grantOf(KindPeople))).Payload, grant.Signature})
	long := grantOf(KindNetwork)
	long.NotAfter++
	refuse("a grant longer than an hour", "judge", TypeGrant, must(Sign(judge, TypeGrant, long)))
	ending := grantOf(KindHome)
	ending.NotAfter = issued + 60
	refuse("a home grant with an end", "judge", TypeGrant, must(Sign(judge, TypeGrant, ending)))
	odd := theList()
	odd.Entries[1].Kind = "rule"
	refuse("a list with an unknown kind", "standin", TypeList, must(Sign(standInKey, TypeList, odd)))
	short := theList()
	short.Entries = short.Entries[:1]
	refuse("a list cut short", "standin", TypeList, must(Sign(standInKey, TypeList, short)))
	open := theList()
	open.Complete = false
	refuse("a list that says it is not complete", "standin", TypeList, must(Sign(standInKey, TypeList, open)))

	for i, part := range []Kind{KindNetwork, KindPeople} {
		a, b := hexOf(byte(0x11+0x22*i)), hexOf(byte(0x22+0x22*i))
		var content any = &NetworkBox{Nodes: []BoxNode{{NodeID: theNode, PublicKey: hexOf(0xaa), CredentialSHA256: hexOf(0xee),
			State: must(Sign(home, TypeNodeState, theState()))}}}
		if part == KindPeople {
			person := "user-7"
			content = &PeopleBox{Codes: []BoxCodes{{Person: person, SHA256: []string{hexOf(0xef)}}}, People: []BoxPerson{{ID: person, Name: "Ada"}},
				Devices: []BoxDevice{{PublicKey: hexOf(0xaa), Name: "phone", Person: &person}, {PublicKey: hexOf(0xbb), Name: "printer"}}}
		}
		raw, nonce := must(json.Marshal(content)), bytes.Repeat([]byte{byte(9 + i)}, 12)
		_, label, err := boxCipher(part, boxNo, a, b)
		v.Boxes = append(v.Boxes, boxVector{Part: part, Number: boxNo, ShareJudge: a, ShareStandIn: b,
			KeyHex: hex.EncodeToString(must(boxKey(part, a, b))), NonceHex: hex.EncodeToString(nonce), Additional: string(must(label, err)),
			Plain: string(raw), Sealed: must(sealPart(part, boxNo, a, b, raw, bytes.Clone(nonce)))})
	}
	return v
}

func payloadFor(t Type) checked {
	switch t {
	case TypeGrant:
		return &Grant{}
	case TypeNodeState:
		return &NodeState{}
	case TypeList:
		return &List{}
	case TypeBeat:
		return &Beat{}
	case TypeBox:
		return &Box{}
	}
	return &anything{}
}

type anything map[string]any

func (*anything) Check() error { return nil }

func TestVectors(t *testing.T) {
	path := filepath.Join("testdata", "vectors.json")
	made := append(must(json.MarshalIndent(makeVectors(), "", "  ")), '\n')
	if *update {
		if err := os.WriteFile(path, made, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	stored, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(stored, made) {
		t.Fatal("this code writes other bytes than testdata/vectors.json: the others could not read them")
	}
	var v vectors
	if err := json.Unmarshal(stored, &v); err != nil {
		t.Fatal(err)
	}
	for _, e := range v.Envelopes {
		if err := Open(v.Keys[e.Signer].Public, e.Type, e.Envelope, payloadFor(e.Type)); err != nil {
			t.Errorf("%s: %v", e.Name, err)
		}
	}
	for _, e := range v.Refused {
		if err := Open(v.Keys[e.Signer].Public, e.Type, e.Envelope, payloadFor(e.Type)); err == nil {
			t.Errorf("%s: taken", e.Why)
		}
	}
	for _, b := range v.Boxes {
		var got json.RawMessage
		if err := OpenPart(b.Part, b.Number, b.ShareJudge, b.ShareStandIn, b.Sealed, &got); err != nil || string(got) != b.Plain {
			t.Errorf("the %s box: %v, %s", b.Part, err, got)
		}
	}
}

func TestAnEnvelopeCountsForOneKeyAndOnePurpose(t *testing.T) {
	e := must(Sign(judge, TypeGrant, grantOf(KindNetwork)))
	open := func(signer string, typ Type, e *Envelope) error { return Open(signer, typ, e, &Grant{}) }
	if err := open(PublicKey(judge), TypeGrant, e); err != nil {
		t.Fatal(err)
	}
	for _, typ := range []Type{TypeJudgeRequest, TypeBox, TypeNodeState, TypeList, TypeStandInRequest, TypeBeat} {
		if err := open(PublicKey(judge), typ, e); !errors.Is(err, ErrSignature) {
			t.Errorf("a grant passed for a %s: %v", typ, err)
		}
	}
	if err := open(PublicKey(home), TypeGrant, e); !errors.Is(err, ErrSignature) {
		t.Errorf("the judge's word passed for home's: %v", err)
	}
	for name, bad := range map[string]*Envelope{
		"none":                 nil,
		"empty":                {},
		"upper-case signature": {e.Payload, strings.ToUpper(e.Signature)},
		"base64 for addresses": {strings.TrimRight(e.Payload, "=") + "-_", e.Signature},
		"short signature":      {e.Payload, e.Signature[2:]},
	} {
		if open(PublicKey(judge), TypeGrant, bad) == nil {
			t.Errorf("%s: taken", name)
		}
	}
	if open("", TypeGrant, e) == nil || open(strings.ToUpper(PublicKey(judge)), TypeGrant, e) == nil {
		t.Error("a key that is none verified")
	}
	broken := []byte("{\"number\":1,\"kind\":\"\xff\"}")
	if err := open(PublicKey(judge), TypeGrant, &Envelope{base64.StdEncoding.EncodeToString(broken),
		hex.EncodeToString(ed25519.Sign(judge, signedBytes(TypeGrant, broken)))}); err == nil || errors.Is(err, ErrSignature) {
		t.Errorf("bytes that are no UTF-8: %v", err)
	}
}

func TestWhichGrantCounts(t *testing.T) {
	inOrder := []Grant{
		{Number: 11, Kind: KindPeople, NotAfter: 9000},
		{Number: 12, Kind: KindNetwork, NotAfter: 100},
		{Number: 12, Kind: KindNetwork, NotAfter: 200},
		{Number: 12, Kind: KindPeople, NotAfter: 150},
		{Number: 13, Kind: KindHome},
	}
	for i := range inOrder {
		for j := range inOrder {
			if got := inOrder[i].Newer(inOrder[j]); got != (i > j) {
				t.Errorf("%+v newer than %+v: %v", inOrder[i], inOrder[j], got)
			}
		}
	}
}

func TestAPartOpensOnlyAsWhatItIs(t *testing.T) {
	a, b := NewShare(), NewShare()
	sealed := must(SealPart(KindNetwork, 7, a, b, map[string]int{"x": 1}))
	var got map[string]int
	if err := OpenPart(KindNetwork, 7, a, b, sealed, &got); err != nil || got["x"] != 1 {
		t.Fatalf("%v %v", got, err)
	}
	for name, err := range map[string]error{
		"another number":      OpenPart(KindNetwork, 8, a, b, sealed, &got),
		"the other part":      OpenPart(KindPeople, 7, a, b, sealed, &got),
		"no such part":        OpenPart(KindHome, 7, a, b, sealed, &got),
		"half of the key":     OpenPart(KindNetwork, 7, a, hexOf(0), sealed, &got),
		"a changed character": OpenPart(KindNetwork, 7, a, b, "A"+sealed[1:len(sealed)-6]+"AAAA==", &got),
		"nothing":             OpenPart(KindNetwork, 7, a, b, "", &got),
	} {
		if err == nil {
			t.Errorf("%s: opened", name)
		}
	}
	if again := must(SealPart(KindNetwork, 7, a, b, map[string]int{"x": 1})); again == sealed {
		t.Error("sealed twice with one nonce")
	}
}
