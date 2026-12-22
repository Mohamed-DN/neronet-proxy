package release

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/sigbundle"
)

const commit = "0123456789abcdef0123456789abcdef01234567"

func signed(t *testing.T, version string, files ...string) ([]byte, []sigbundle.Signer) {
	t.Helper()
	key, err := sigbundle.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	data, err := Sign(key, version, commit, time.Unix(1, 0), files)
	if err != nil {
		t.Fatal(err)
	}
	return data, []sigbundle.Signer{key.Signer("test")}
}

func write(t *testing.T, dir, name, content string) string {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestAnAlteredFileIsRefused(t *testing.T) {
	dir := t.TempDir()
	deb, msi := write(t, dir, "neronet.deb", "genuine"), write(t, dir, "neronet.msi", "other")
	data, trusted := signed(t, "v4.1.0", deb, msi)
	m, err := Open(data, trusted)
	if err != nil {
		t.Fatal(err)
	}
	if err := m.CheckFile(deb); err != nil {
		t.Fatalf("the genuine file was refused: %v", err)
	}
	for name, content := range map[string]string{
		"neronet.deb":   "genuinE", // same size
		"neronet.msi":   "genuine", // a genuine file under another one's name
		"elsewhere.deb": "genuine",
	} {
		if err := m.CheckFile(write(t, t.TempDir(), name, content)); !errors.Is(err, ErrFile) {
			t.Errorf("%s: want ErrFile, got %v", name, err)
		}
	}
}

func TestAManifestOfAnotherKeyOrNoKeyIsRefused(t *testing.T) {
	file := write(t, t.TempDir(), "neronet.deb", "x")
	data, _ := signed(t, "v4.1.0", file)
	_, others := signed(t, "v4.1.0", file)
	if _, err := Open(data, others); !errors.Is(err, sigbundle.ErrUntrusted) {
		t.Fatalf("want ErrUntrusted, got %v", err)
	}
	if _, err := Open(data, nil); !errors.Is(err, ErrNoReleaseKey) {
		t.Fatalf("a build without a release key must say so, got %v", err)
	}
}

func TestAnOlderReleaseIsRefused(t *testing.T) {
	data, trusted := signed(t, "v4.1.0", write(t, t.TempDir(), "neronet.deb", "x"))
	m, err := Open(data, trusted)
	if err != nil {
		t.Fatal(err)
	}
	for installed, want := range map[string]error{"v4.0.9": nil, "v4.1.0": nil, "v4.1.0-rc1": nil, "v4.1.1": ErrOlder, "v4.10.0": ErrOlder} {
		if err := m.NotOlderThan(installed); !errors.Is(err, want) {
			t.Errorf("installed %s: want %v, got %v", installed, want, err)
		}
	}
	if m.NotOlderThan("dev") == nil {
		t.Error("an installed version that cannot be compared was accepted")
	}
}

func TestSignRefusesWhatCannotBeChecked(t *testing.T) {
	key, err := sigbundle.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	good, spaced := write(t, dir, "a.deb", "x"), write(t, dir, "a b.deb", "x")
	for name, call := range map[string]func() ([]byte, error){
		"version":   func() ([]byte, error) { return Sign(key, "4.1", commit, time.Now(), []string{good}) },
		"commit":    func() ([]byte, error) { return Sign(key, "v4.1.0", "main", time.Now(), []string{good}) },
		"no file":   func() ([]byte, error) { return Sign(key, "v4.1.0", commit, time.Now(), nil) },
		"twice":     func() ([]byte, error) { return Sign(key, "v4.1.0", commit, time.Now(), []string{good, good}) },
		"file name": func() ([]byte, error) { return Sign(key, "v4.1.0", commit, time.Now(), []string{spaced}) },
	} {
		if _, err := call(); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

// What is embedded must always parse, or every client would lose the check at once.
func TestEmbeddedRootsAreUsable(t *testing.T) {
	if _, err := TrustedSigners(); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(rootsJSON), "encrypted_seeds") {
		t.Fatal("a private key file was put among the trusted keys")
	}
	key, err := sigbundle.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	half := key.Signer("half")
	half.Keys = half.Keys[:1]
	data, _ := json.Marshal(map[string]any{"signers": []sigbundle.Signer{half}})
	if _, err := parseRoots(data); err == nil {
		t.Fatal("a release key with one algorithm was accepted")
	}
}
