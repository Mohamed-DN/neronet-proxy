package sigbundle

import (
	"bytes"
	"crypto/mldsa"
	"encoding/json"
	"errors"
	"testing"
)

func newKey(t *testing.T) *PrivateKey {
	t.Helper()
	k, err := GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func sign(t *testing.T, k *PrivateKey, context, payload string) *Bundle {
	t.Helper()
	b, err := k.Sign(context, []byte(payload))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestABundleSurvivesTheWireAndNamesItsSigner(t *testing.T) {
	k := newKey(t)
	wire, err := json.Marshal(sign(t, k, "release", `{"a": 1}`))
	if err != nil {
		t.Fatal(err)
	}
	b, err := Parse(wire)
	if err != nil {
		t.Fatal(err)
	}
	other := newKey(t).Signer("other")
	payload, signer, err := b.Verify("release", []Signer{other, k.Signer("owner")})
	if err != nil || string(payload) != `{"a": 1}` || signer.Name != "owner" {
		t.Fatalf("payload %q, signer %v, %v", payload, signer, err)
	}
}

// Each case removes or replaces one thing. None may verify: above all, one valid algorithm
// out of two is no signature.
func TestNothingLessThanEveryAlgorithmIsAccepted(t *testing.T) {
	k, stranger := newKey(t), newKey(t)
	trusted := []Signer{k.Signer("owner")}
	flip := func(b []byte) []byte { c := bytes.Clone(b); c[len(c)/2] ^= 1; return c }
	cases := map[string]func(b *Bundle){
		"changed payload":         func(b *Bundle) { b.Payload = flip(b.Payload) },
		"no signature":            func(b *Bundle) { b.Signatures = nil },
		"ed25519 only":            func(b *Bundle) { b.Signatures = b.Signatures[:1] },
		"ml-dsa only":             func(b *Bundle) { b.Signatures = b.Signatures[1:] },
		"damaged ed25519":         func(b *Bundle) { b.Signatures[0].Sig = flip(b.Signatures[0].Sig) },
		"damaged ml-dsa":          func(b *Bundle) { b.Signatures[1].Sig = flip(b.Signatures[1].Sig) },
		"empty ml-dsa":            func(b *Bundle) { b.Signatures[1].Sig = nil },
		"ml-dsa of a stranger":    func(b *Bundle) { b.Signatures[1].Sig = sign(t, stranger, "release", "doc").Signatures[1].Sig },
		"ed25519 named as ml-dsa": func(b *Bundle) { b.Signatures[1].Alg = AlgEd25519 },
		"reserved algorithm":      func(b *Bundle) { b.Signatures[1].Alg = AlgSLHDSA },
		"another purpose":         func(b *Bundle) { b.Context = "membership" },
		"signed for another":      func(b *Bundle) { *b = *sign(t, k, "membership", "doc"); b.Context = "release" },
		"context moved to payload": func(b *Bundle) {
			*b = *sign(t, k, "rel", "ease\x00doc")
			b.Context = "release"
			b.Payload = []byte("doc")
		},
		"signed by a stranger": func(b *Bundle) { *b = *sign(t, stranger, "release", "doc") },
		"stranger claims the owner": func(b *Bundle) {
			s := sign(t, stranger, "release", "doc")
			b.Signatures[0].Sig, b.Signatures[1].Sig = s.Signatures[0].Sig, s.Signatures[1].Sig
		},
	}
	for name, change := range cases {
		t.Run(name, func(t *testing.T) {
			b := sign(t, k, "release", "doc")
			change(b)
			if _, _, err := b.Verify("release", trusted); !errors.Is(err, ErrUntrusted) {
				t.Fatalf("want ErrUntrusted, got %v", err)
			}
		})
	}
	if _, _, err := sign(t, k, "release", "doc").Verify("release", nil); !errors.Is(err, ErrUntrusted) {
		t.Fatalf("with nobody trusted: want ErrUntrusted, got %v", err)
	}
}

// A trust list that asks for less than both algorithms is a mistake to report, not a policy.
func TestATrustedSignerNeedsBothAlgorithms(t *testing.T) {
	k := newKey(t)
	full := k.Signer("owner")
	short := full
	short.Keys = full.Keys[:1]
	swapped := Signer{Keys: []PublicKey{full.Keys[1], full.Keys[0]}}
	small, err := mldsa.GenerateKey(mldsa.MLDSA65())
	if err != nil {
		t.Fatal(err)
	}
	weaker := Signer{Keys: []PublicKey{full.Keys[0], {Alg: AlgMLDSA87, Key: small.PublicKey().Bytes()}}}
	for name, s := range map[string]Signer{"none": {}, "one": short, "swapped": swapped, "ml-dsa-65": weaker} {
		if _, _, err := sign(t, k, "release", "doc").Verify("release", []Signer{s}); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestKeyFile(t *testing.T) {
	k := newKey(t)
	pass := []byte("correct horse battery")
	data, err := k.Encrypt("owner", pass)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(data, k.seeds()[:16]) {
		t.Fatal("the seed is readable in the file")
	}
	got, signer, err := Decrypt(data, pass)
	if err != nil || signer.Name != "owner" || signer.ID() != k.Signer("").ID() {
		t.Fatalf("signer %v, %v", signer.Name, err)
	}
	if _, _, err := sign(t, got, "release", "doc").Verify("release", []Signer{k.Signer("owner")}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := Decrypt(data, []byte("wrong horse battery")); err == nil {
		t.Fatal("a wrong passphrase opened the file")
	}
	if _, _, err := Decrypt(bytes.Replace(data, []byte(`"owner"`), []byte(`"other"`), 1), pass); err == nil {
		t.Fatal("a key file with another name opened")
	}
	if _, err := k.Encrypt("owner", []byte("short")); err == nil {
		t.Fatal("a short passphrase was accepted")
	}
}

func FuzzParseAndVerify(f *testing.F) {
	k, err := GenerateKey()
	if err != nil {
		f.Fatal(err)
	}
	b, _ := k.Sign("release", []byte("doc"))
	wire, _ := json.Marshal(b)
	f.Add(wire)
	f.Add([]byte(`{}`))
	trusted := []Signer{k.Signer("owner")}
	f.Fuzz(func(t *testing.T, data []byte) {
		b, err := Parse(data)
		if err != nil {
			return
		}
		if payload, _, err := b.Verify("release", trusted); err == nil && string(payload) != "doc" {
			t.Fatalf("accepted %q", payload)
		}
	})
}
