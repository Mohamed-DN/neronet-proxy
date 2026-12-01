//go:build windows

package keystore

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestDPAPISecretRoundTrip(t *testing.T) {
	dir := t.TempDir()
	s1, err := platformSecret(dir)
	if err != nil {
		t.Fatal(err)
	}
	blob, err := os.ReadFile(filepath.Join(dir, secretFileName))
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(blob, s1) {
		t.Fatal("the secret is on disk in the clear")
	}
	if len(blob) <= secretLen {
		t.Fatalf("blob is %d bytes: not a DPAPI blob", len(blob))
	}
	s2, err := platformSecret(dir)
	if err != nil || !bytes.Equal(s1, s2) {
		t.Fatalf("DPAPI round trip: %v", err)
	}
	// A blob protected without the key store's entropy is refused.
	other, err := dpapiProtect(bytes.Repeat([]byte{1}, secretLen), nil, true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := dpapiUnprotect(other, secretEntropy); err == nil {
		t.Fatal("a blob made without the key store's entropy opened")
	}
	// The whole store, end to end, on top of it.
	ks, err := NewFileKeyStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := ks.StoreKey("k", []byte("v")); err != nil {
		t.Fatal(err)
	}
	ks2, err := NewFileKeyStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := ks2.LoadKey("k"); err != nil || string(got) != "v" {
		t.Fatalf("store over a DPAPI secret: %v", err)
	}
}

func TestDPAPIMigrationFromMachineSecret(t *testing.T) {
	dir := t.TempDir()
	want := bytes.Repeat([]byte{3}, 32)
	writeLegacyStore(t, dir, map[string][]byte{"node": want})
	ks, err := NewFileKeyStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := ks.LoadKey("node"); err != nil || !bytes.Equal(got, want) {
		t.Fatalf("legacy key: %v", err)
	}
	if legacyFiles(dir) != 0 {
		t.Fatal("not rewritten")
	}
}
