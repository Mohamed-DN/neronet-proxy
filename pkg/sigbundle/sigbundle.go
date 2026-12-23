// Package sigbundle signs a document with several algorithms at once and accepts it only
// when every one of them verifies.
//
// It is for the few signatures that live for years: a release, the owner's word on which
// devices belong to a network. Each signer holds an Ed25519 and an ML-DSA-87 key (FIPS
// 204). A forger needs both, so neither a quantum computer nor a flaw in the newer
// algorithm is enough. Which algorithms are required comes from the trusted signer, never
// from the document: a document with one signature missing is refused, not accepted with
// less.
package sigbundle

import (
	"crypto/ed25519"
	"crypto/mldsa"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
)

// The algorithm names of the wire format. SLH-DSA is reserved, for a family that rests
// neither on curves nor on lattices: no signer may name it until it is implemented.
const (
	AlgEd25519 = "ed25519"
	AlgMLDSA87 = "ml-dsa-87"
	AlgSLHDSA  = "slh-dsa-sha2-256s"
)

const domain = "NeroNet signed document v1\x00"

// MaxPayload bounds what is parsed before a signature has been checked.
const MaxPayload = 4 << 20

// ErrUntrusted means that no trusted signer signed the document with all its keys.
var ErrUntrusted = errors.New("the signature is not one of a trusted key")

// PublicKey is one algorithm's half of a signer.
type PublicKey struct {
	Alg string `json:"alg"`
	Key []byte `json:"key"`
}

// ID names the key: SHA-256 over the algorithm and the key.
func (k PublicKey) ID() string {
	sum := sha256.Sum256(append([]byte(k.Alg+"\x00"), k.Key...))
	return hex.EncodeToString(sum[:])
}

// Signer is a party whose signature is trusted. Every key in it has to sign.
type Signer struct {
	Name string      `json:"name"`
	Keys []PublicKey `json:"keys"`
}

// ID names the signer: SHA-256 over the ids of its keys, in the order of Check.
func (s Signer) ID() string {
	h := sha256.New()
	for _, k := range s.Keys {
		h.Write([]byte(k.ID()))
	}
	return hex.EncodeToString(h.Sum(nil))
}

// Check accepts a signer with exactly one Ed25519 and one ML-DSA-87 key, in that order.
func (s Signer) Check() error {
	if len(s.Keys) != 2 || s.Keys[0].Alg != AlgEd25519 || s.Keys[1].Alg != AlgMLDSA87 {
		return errors.New("a signer needs one ed25519 and one ml-dsa-87 key, in that order")
	}
	if len(s.Keys[0].Key) != ed25519.PublicKeySize {
		return errors.New("the ed25519 key has the wrong length")
	}
	if _, err := mldsa.NewPublicKey(mldsa.MLDSA87(), s.Keys[1].Key); err != nil {
		return fmt.Errorf("the ml-dsa-87 key is not usable: %w", err)
	}
	return nil
}

// Signature is one algorithm's signature.
type Signature struct {
	Alg   string `json:"alg"`
	KeyID string `json:"key_id"`
	Sig   []byte `json:"sig"`
}

// Bundle is a signed document. Payload is the exact bytes that were signed: a reader parses
// those, never a copy that was encoded again.
type Bundle struct {
	Context    string      `json:"context"`
	Payload    []byte      `json:"payload"`
	Signatures []Signature `json:"signatures"`
}

// message is what every algorithm signs. The context is inside, and ends at the first zero
// byte, so a document made for one purpose does not verify as another.
func message(context string, payload []byte) ([]byte, error) {
	if context == "" || strings.ContainsRune(context, 0) {
		return nil, errors.New("the context must be a non-empty text without a zero byte")
	}
	return slices.Concat([]byte(domain), []byte(context), []byte{0}, payload), nil
}

// PrivateKey is a signer's private half: one seed for each algorithm.
type PrivateKey struct {
	ed ed25519.PrivateKey
	ml *mldsa.PrivateKey
}

const seedLen = ed25519.SeedSize + mldsa.PrivateKeySize

// GenerateKey makes a new signer from the system's random source.
func GenerateKey() (*PrivateKey, error) {
	seeds := make([]byte, seedLen)
	if _, err := rand.Read(seeds); err != nil {
		return nil, err
	}
	return keyFromSeeds(seeds)
}

func keyFromSeeds(seeds []byte) (*PrivateKey, error) {
	if len(seeds) != seedLen {
		return nil, errors.New("the signing key has the wrong length")
	}
	ml, err := mldsa.NewPrivateKey(mldsa.MLDSA87(), seeds[ed25519.SeedSize:])
	if err != nil {
		return nil, err
	}
	return &PrivateKey{ed: ed25519.NewKeyFromSeed(seeds[:ed25519.SeedSize]), ml: ml}, nil
}

func (k *PrivateKey) seeds() []byte { return slices.Concat(k.ed.Seed(), k.ml.Bytes()) }

// Signer is the public half, under the name given.
func (k *PrivateKey) Signer(name string) Signer {
	return Signer{Name: name, Keys: []PublicKey{
		{Alg: AlgEd25519, Key: k.ed.Public().(ed25519.PublicKey)},
		{Alg: AlgMLDSA87, Key: k.ml.PublicKey().Bytes()},
	}}
}

// Sign signs payload for one purpose, with every key.
func (k *PrivateKey) Sign(context string, payload []byte) (*Bundle, error) {
	if len(payload) > MaxPayload {
		return nil, errors.New("the document is too large to sign")
	}
	msg, err := message(context, payload)
	if err != nil {
		return nil, err
	}
	ml, err := k.ml.Sign(rand.Reader, msg, &mldsa.Options{})
	if err != nil {
		return nil, err
	}
	keys := k.Signer("").Keys
	return &Bundle{Context: context, Payload: payload, Signatures: []Signature{
		{Alg: AlgEd25519, KeyID: keys[0].ID(), Sig: ed25519.Sign(k.ed, msg)},
		{Alg: AlgMLDSA87, KeyID: keys[1].ID(), Sig: ml},
	}}, nil
}

// Parse reads a bundle. It checks the form only; Verify checks the signatures.
func Parse(data []byte) (*Bundle, error) {
	if len(data) > 2*MaxPayload {
		return nil, errors.New("the signed document is too large")
	}
	var b Bundle
	if err := json.Unmarshal(data, &b); err != nil {
		return nil, errors.New("not a signed document")
	}
	return &b, nil
}

// Verify returns the payload and the signer that signed it for this purpose. A signer counts
// only when each of its keys has a valid signature. Signatures of other keys are ignored, so
// that a document can carry those of an old and a new signer while one replaces the other.
func (b *Bundle) Verify(context string, trusted []Signer) ([]byte, *Signer, error) {
	if b.Context != context {
		return nil, nil, fmt.Errorf("%w: it was made for another purpose", ErrUntrusted)
	}
	msg, err := message(context, b.Payload)
	if err != nil {
		return nil, nil, err
	}
	for i := range trusted {
		signer := &trusted[i]
		if err := signer.Check(); err != nil {
			return nil, nil, fmt.Errorf("trusted key %q: %w", signer.Name, err)
		}
		if b.signedByAll(signer.Keys, msg) {
			return b.Payload, signer, nil
		}
	}
	return nil, nil, ErrUntrusted
}

func (b *Bundle) signedByAll(keys []PublicKey, msg []byte) bool {
	for _, key := range keys {
		id := key.ID()
		at := slices.IndexFunc(b.Signatures, func(s Signature) bool { return s.Alg == key.Alg && s.KeyID == id })
		if at < 0 || !verifyOne(key, msg, b.Signatures[at].Sig) {
			return false
		}
	}
	return len(keys) > 0
}

func verifyOne(key PublicKey, msg, sig []byte) bool {
	switch key.Alg {
	case AlgEd25519:
		return len(key.Key) == ed25519.PublicKeySize && ed25519.Verify(key.Key, msg, sig)
	case AlgMLDSA87:
		pub, err := mldsa.NewPublicKey(mldsa.MLDSA87(), key.Key)
		return err == nil && mldsa.Verify(pub, msg, sig, &mldsa.Options{}) == nil
	}
	return false
}
