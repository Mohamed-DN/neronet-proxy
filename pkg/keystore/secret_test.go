package keystore

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"

	"golang.org/x/crypto/hkdf"
)

// writeLegacyStore lays down a store exactly as the code did before the secret was random: the key is derived
// from the name of the machine and each file is nonce||ciphertext with no header.
func writeLegacyStore(t *testing.T, dir string, keys map[string][]byte) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	salt := make([]byte, 32)
	_, _ = rand.Read(salt)
	if err := os.WriteFile(filepath.Join(dir, saltFileName), salt, 0o600); err != nil {
		t.Fatal(err)
	}
	encKey := make([]byte, 32)
	if _, err := io.ReadFull(hkdf.New(sha256.New, legacyMachineSecret(), salt, []byte("NeroNet-Keystore-v4-Binding")), encKey); err != nil {
		t.Fatal(err)
	}
	block, _ := aes.NewCipher(encKey)
	gcm, _ := cipher.NewGCM(block)
	for alias, key := range keys {
		nonce := make([]byte, gcm.NonceSize())
		_, _ = rand.Read(nonce)
		ct := gcm.Seal(nonce, nonce, key, []byte(alias))
		h := sha256.Sum256([]byte(alias))
		if err := os.WriteFile(filepath.Join(dir, fmt.Sprintf("%x.key", h[:16])), ct, 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

func TestSameMachineNameDoesNotMeanSameKey(t *testing.T) {
	a, b := t.TempDir(), t.TempDir()
	ksA, err := NewFileKeyStore(a)
	if err != nil {
		t.Fatal(err)
	}
	// Two installations that share the machine name and even the salt file.
	salt, err := os.ReadFile(filepath.Join(a, saltFileName))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(b, saltFileName), salt, 0o600); err != nil {
		t.Fatal(err)
	}
	ksB, err := NewFileKeyStore(b)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Equal(ksA.encKey, ksB.encKey) {
		t.Fatal("two installations derived the same encryption key: the secret is the machine name")
	}
	// And a key written by one is not readable by the other.
	if err := ksA.StoreKey("k", []byte("0123456789abcdef0123456789abcdef")); err != nil {
		t.Fatal(err)
	}
	data, _ := os.ReadFile(ksA.keyPath("k"))
	if err := os.WriteFile(ksB.keyPath("k"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ksB.LoadKey("k"); !errors.Is(err, ErrTamperedKey) {
		t.Fatalf("a key from another installation opened: %v", err)
	}
}

func TestSecretFilePermissions(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX modes")
	}
	dir := t.TempDir()
	if _, err := NewFileKeyStore(dir); err != nil {
		t.Fatal(err)
	}
	fi, err := os.Stat(filepath.Join(dir, secretFileName))
	if err != nil {
		t.Fatalf("no secret file: %v", err)
	}
	if fi.Mode().Perm() != 0o600 {
		t.Fatalf("secret file mode %04o, want 0600", fi.Mode().Perm())
	}
	if !ownedByCurrentUser(fi) {
		t.Fatal("secret file is not owned by the running user")
	}
	// A secret file anyone can read is refused, not used.
	if err := os.Chmod(filepath.Join(dir, secretFileName), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := NewFileKeyStore(dir); err == nil {
		t.Fatal("a world-readable secret file was accepted")
	}
}

func TestSecretIsRandomAndStable(t *testing.T) {
	dir := t.TempDir()
	s1, err := platformSecret(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(s1) != 32 {
		t.Fatalf("secret is %d bytes, want 32", len(s1))
	}
	if bytes.Equal(s1, legacyMachineSecret()) {
		t.Fatal("secret is the machine name")
	}
	s2, err := platformSecret(dir)
	if err != nil || !bytes.Equal(s1, s2) {
		t.Fatalf("second read differs: %v", err)
	}
	other, _ := platformSecret(t.TempDir())
	if bytes.Equal(s1, other) {
		t.Fatal("two directories got the same secret")
	}
}

func TestSecretCreatedOnceUnderRace(t *testing.T) {
	dir := t.TempDir()
	const n = 16
	got := make([][]byte, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			got[i], _ = platformSecret(dir)
		}(i)
	}
	wg.Wait()
	for i := range got {
		if len(got[i]) != 32 || !bytes.Equal(got[i], got[0]) {
			t.Fatalf("racing callers disagree on the secret (caller %d)", i)
		}
	}
}

func TestSecretFromSystemdCredential(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("systemd credentials are Linux")
	}
	cred := t.TempDir()
	want := bytes.Repeat([]byte{7}, 32)
	if err := os.WriteFile(filepath.Join(cred, secretFileName), want, 0o400); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CREDENTIALS_DIRECTORY", cred)
	dir := t.TempDir()
	got, err := platformSecret(dir)
	if err != nil || !bytes.Equal(got, want) {
		t.Fatalf("credential not used: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, secretFileName)); err == nil {
		t.Fatal("a secret file was written next to a credential")
	}
	// A credential that is too short is an error, not a silent fallback to a file.
	_ = os.Remove(filepath.Join(cred, secretFileName))
	if err := os.WriteFile(filepath.Join(cred, secretFileName), []byte("short"), 0o400); err != nil {
		t.Fatal(err)
	}
	if _, err := platformSecret(dir); err == nil {
		t.Fatal("a 5-byte credential was accepted")
	}
}

func TestMigrationFromMachineSecret(t *testing.T) {
	dir := t.TempDir()
	keys := map[string][]byte{
		"node-identity-key": bytes.Repeat([]byte{1}, 32),
		"signing":           bytes.Repeat([]byte{2}, 64),
	}
	writeLegacyStore(t, dir, keys)
	if n := legacyFiles(dir); n != 2 {
		t.Fatalf("test setup: %d legacy files, want 2", n)
	}

	ks, err := NewFileKeyStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if ks.legacyKey == nil {
		t.Fatal("a store in the old format did not get the old derivation to open it with")
	}
	for alias, want := range keys {
		got, err := ks.LoadKey(alias)
		if err != nil || !bytes.Equal(got, want) {
			t.Fatalf("legacy key %q did not open: %v", alias, err)
		}
	}
	// Rewritten: no file is in the old format any more, and the old derivation is switched off.
	if n := legacyFiles(dir); n != 0 {
		t.Fatalf("%d files still in the old format", n)
	}
	if ks.legacyKey != nil {
		t.Fatal("the machine-name key is still held after the last file was rewritten")
	}
	if _, err := os.Stat(filepath.Join(dir, migratedMarker)); err != nil {
		t.Fatalf("no migration marker: %v", err)
	}
	// The atomic rewrite leaves no temporary file behind.
	if tmp, _ := filepath.Glob(filepath.Join(dir, "*.tmp.*")); len(tmp) != 0 {
		t.Fatalf("temporary files left: %v", tmp)
	}
	// A reopen with the new secret alone reads everything.
	ks2, err := NewFileKeyStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if ks2.legacyKey != nil {
		t.Fatal("the machine-name key is derived again after the migration")
	}
	for alias, want := range keys {
		got, err := ks2.LoadKey(alias)
		if err != nil || !bytes.Equal(got, want) {
			t.Fatalf("migrated key %q did not open: %v", alias, err)
		}
	}
	// A file planted in the old format is not accepted any more.
	planted := t.TempDir()
	writeLegacyStore(t, planted, map[string][]byte{"x": {9}})
	h := sha256.Sum256([]byte("x"))
	data, _ := os.ReadFile(filepath.Join(planted, fmt.Sprintf("%x.key", h[:16])))
	if err := os.WriteFile(ks2.keyPath("x"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ks2.LoadKey("x"); !errors.Is(err, ErrTamperedKey) {
		t.Fatalf("a downgraded file opened: %v", err)
	}
}

func TestMigrationSurvivesARestartHalfWay(t *testing.T) {
	dir := t.TempDir()
	writeLegacyStore(t, dir, map[string][]byte{"a": {1}, "b": {2}})
	ks, err := NewFileKeyStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ks.LoadKey("a"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, migratedMarker)); err == nil {
		t.Fatal("marked migrated with one legacy file left")
	}
	ks2, err := NewFileKeyStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := ks2.LoadKey("b"); err != nil || !bytes.Equal(got, []byte{2}) {
		t.Fatalf("second key after a restart: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, migratedMarker)); err != nil {
		t.Fatal("not marked migrated after the last file")
	}
}

func TestFreshStoreIsNeverLegacy(t *testing.T) {
	dir := t.TempDir()
	ks, err := NewFileKeyStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if ks.legacyKey != nil {
		t.Fatal("a fresh store derives the machine-name key")
	}
	if err := ks.StoreKey("a", []byte("v")); err != nil {
		t.Fatal(err)
	}
	if n := legacyFiles(dir); n != 0 {
		t.Fatalf("%d legacy-format files in a fresh store", n)
	}
}

func TestExplicitSecretStoreUpgradesInPlace(t *testing.T) {
	// The Android path: the secret handed in was always the key, so an old-format file opens with it and is
	// rewritten in the new format.
	dir := t.TempDir()
	secret := bytes.Repeat([]byte{5}, 32)
	salt := bytes.Repeat([]byte{6}, 32)
	if err := os.WriteFile(filepath.Join(dir, saltFileName), salt, 0o600); err != nil {
		t.Fatal(err)
	}
	encKey, _ := deriveKey(secret, salt)
	ct, _ := seal(encKey, "k", []byte("value"))
	h := sha256.Sum256([]byte("k"))
	if err := os.WriteFile(filepath.Join(dir, fmt.Sprintf("%x.key", h[:16])), ct, 0o600); err != nil {
		t.Fatal(err)
	}
	ks, err := NewFileKeyStoreWithSecret(dir, secret)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := ks.LoadKey("k"); err != nil || string(got) != "value" {
		t.Fatalf("old file with the secret handed in: %v", err)
	}
	if legacyFiles(dir) != 0 {
		t.Fatal("file not rewritten")
	}
	if _, err := os.Stat(filepath.Join(dir, secretFileName)); err == nil {
		t.Fatal("a platform secret was created next to one handed in")
	}
}
