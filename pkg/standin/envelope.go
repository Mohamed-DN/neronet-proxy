// Package standin holds what home, the judge, the stand-in server and the devices say to each other in survival mode: the
// signed envelope, what is inside, and the sealed boxes a stand-in keeps.
//
// The judge and home are written in JavaScript. testdata/vectors.json holds the same bytes for all of them.
package standin

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"unicode/utf8"
)

// Capability is announced by a node that knows the rules for a stand-in.
const Capability = "stand-in-v1"

// Type is what an envelope is for. It is part of the signed bytes, so one never passes for another.
type Type string

const (
	TypeJudgeRequest   Type = "judge-request"
	TypeGrant          Type = "grant"
	TypeBox            Type = "box"
	TypeNodeState      Type = "node-state"
	TypeList           Type = "list"
	TypeStandInRequest Type = "standin-request"
	TypeBeat           Type = "beat"
)

const signedPrefix = "nero-survival-v1\n"

// ErrSignature is an envelope that this key did not sign for this purpose.
var ErrSignature = errors.New("the signature does not hold")

// Envelope is a signed JSON text: Payload in standard base64, Signature in lower-case hexadecimal.
type Envelope struct {
	Payload   string `json:"payload"`
	Signature string `json:"signature"`
}

func signedBytes(t Type, raw []byte) []byte {
	return append([]byte(signedPrefix+string(t)+"\n"), raw...)
}

// Sign puts payload, as JSON, into an envelope.
func Sign(key ed25519.PrivateKey, t Type, payload any) (*Envelope, error) {
	if len(key) != ed25519.PrivateKeySize {
		return nil, errors.New("not an Ed25519 private key")
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	return &Envelope{
		Payload:   base64.StdEncoding.EncodeToString(raw),
		Signature: hex.EncodeToString(ed25519.Sign(key, signedBytes(t, raw))),
	}, nil
}

// checked is a payload that knows what may be in it.
type checked interface{ Check() error }

// Open verifies the envelope over the bytes that came, and only then reads them into payload and checks what they say.
// After an error nothing in payload may be used.
func Open(signer string, t Type, e *Envelope, payload checked) error {
	if e == nil {
		return errors.New("there is no envelope")
	}
	key, err := lowerHex(signer, ed25519.PublicKeySize)
	if err != nil {
		return fmt.Errorf("the key of the signer: %w", err)
	}
	raw, err := base64.StdEncoding.Strict().DecodeString(e.Payload)
	if err != nil {
		return fmt.Errorf("the payload: %w", err)
	}
	signature, err := lowerHex(e.Signature, ed25519.SignatureSize)
	if err != nil {
		return fmt.Errorf("the signature: %w", err)
	}
	if !ed25519.Verify(key, signedBytes(t, raw), signature) {
		return ErrSignature
	}
	if !utf8.Valid(raw) {
		return errors.New("the payload is not UTF-8")
	}
	if err := json.Unmarshal(raw, payload); err != nil {
		return err
	}
	return payload.Check()
}

// PublicKey is the public half as the messages write it.
func PublicKey(key ed25519.PrivateKey) string {
	return hex.EncodeToString(key.Public().(ed25519.PublicKey))
}

func lowerHex(s string, size int) ([]byte, error) {
	if len(s) != 2*size {
		return nil, fmt.Errorf("%d characters instead of %d", len(s), 2*size)
	}
	for _, c := range s {
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return nil, errors.New("not lower-case hexadecimal")
		}
	}
	return hex.DecodeString(s)
}

func isKey(s string) bool {
	_, err := lowerHex(s, 32)
	return err == nil
}
