package control

import (
	"testing"

	"github.com/sovereign/proxy/v4/pkg/crypto"
)

// The console shows the same text for the same key; its test computes it from this rule
// (console/backend/tests/node_admission.test.js), and the vector pins the rule here.
func TestKeyFingerprint(t *testing.T) {
	var key [crypto.KeySize]byte
	for i := range key {
		key[i] = byte(i)
	}
	// printf '%s' 000102...1f | xxd -r -p | sha256sum
	const want = "630d-cd29-66c4-3366-9112-5448-bbb2-5b4f"
	if got := KeyFingerprint(key); got != want {
		t.Fatalf("KeyFingerprint = %s, want %s", got, want)
	}
}
