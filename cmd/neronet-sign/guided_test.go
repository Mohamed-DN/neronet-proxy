package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/release"
	"github.com/sovereign/proxy/v4/pkg/sigbundle"
)

func TestSetupMakesAKeyWithASecondCopyAndReplacesNothing(t *testing.T) {
	dir, stick := filepath.Join(t.TempDir(), "signing"), t.TempDir()
	pass := filepath.Join(t.TempDir(), "pass")
	_ = os.WriteFile(pass, []byte("correct horse battery\n"), 0o600)
	o := setupOptions{dir: dir, passFile: pass, in: bufio.NewReader(strings.NewReader("\"" + stick + "\"\r\n")), now: time.Date(2027, 1, 2, 0, 0, 0, 0, time.UTC)}
	var shown bytes.Buffer
	if err := setup(&shown, o); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{filepath.Join(dir, "owner.key"), filepath.Join(stick, "owner.key")} {
		if _, signer, err := loadKey(path, pass); err != nil || signer.Name != "owner-2027" {
			t.Fatalf("%s: %v %q", path, err, signer.Name)
		}
	}
	if err := setup(&shown, o); err == nil {
		t.Fatal("the key was replaced")
	}
	_ = os.Rename(filepath.Join(dir, "owner.key"), filepath.Join(dir, "away"))
	if err := setup(&shown, o); err == nil || exists(filepath.Join(dir, "owner.key")) {
		t.Fatalf("a new key was made beside the public half of an earlier one: %v", err)
	}
	o.test, o.in = true, nil
	shown.Reset()
	if err := setup(&shown, o); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(shown.String(), "TEST") || !strings.Contains(shown.String(), "no second copy yet") {
		t.Errorf("shown: %q", shown.String())
	}

	// The public half goes into the list programs are built with, once.
	roots := filepath.Join(dir, "roots.json")
	_ = os.WriteFile(roots, []byte(`{"signers":[]}`), 0o600)
	add := []string{"trust", "-public", filepath.Join(dir, "test-public.json"), "-roots", roots}
	if err := run(add, &shown); err != nil {
		t.Fatal(err)
	}
	if run(add, &shown) == nil {
		t.Error("the same key was added twice")
	}
	data, _ := os.ReadFile(roots)
	trusted, err := release.ParseRoots(data)
	if err != nil || len(trusted) != 1 {
		t.Fatal(err, trusted)
	}
	if !errors.Is(release.CheckRoots(trusted, "v4.1.0"), release.ErrTestKey) || release.CheckRoots(trusted, "v4.1.0-test.1") != nil {
		t.Error("the test key is not told from the owner's")
	}
}

func TestPublishStopsAtAnythingUnexpected(t *testing.T) {
	const commit = "0123456789abcdef0123456789abcdef01234567"
	key, _ := sigbundle.GenerateKey()
	other, _ := sigbundle.GenerateKey()
	owner := key.Signer("owner-2026")
	extra := filepath.Join(t.TempDir(), "NeroNet-Setup.exe")
	_ = os.WriteFile(extra, []byte("setup"), 0o600)

	for name, c := range map[string]struct {
		signer  sigbundle.Signer
		inRoots sigbundle.Signer
		draft   string
		forged  bool
		answer  string
		version string
		done    bool
		place   string // of the commit, beside main
	}{
		"all is well":           {owner, owner, "true", false, "yes\n", "v4.1.0", true, "behind"},
		"not on main":           {owner, owner, "true", false, "yes\n", "v4.1.0", false, "ahead"},
		"no yes":                {owner, owner, "true", false, "\n", "v4.1.0", false, "behind"},
		"published already":     {owner, owner, "false", false, "yes\n", "v4.1.0", false, "behind"},
		"a file from elsewhere": {owner, owner, "true", true, "yes\n", "v4.1.0", false, "behind"},
		"key not in programs":   {owner, other.Signer("owner-2025"), "true", false, "yes\n", "v4.1.0", false, "behind"},
		"test key, for all":     {key.Signer("test-1"), key.Signer("test-1"), "true", false, "yes\n", "v4.1.0", false, "behind"},
		"test key, for a test":  {key.Signer("test-1"), key.Signer("test-1"), "true", false, "yes\n", "v4.1.0-test.1", true, "behind"},
	} {
		var calls []string
		var uploaded []byte
		gh := func(args ...string) ([]byte, error) {
			calls = append(calls, strings.Join(args[:2], " "))
			switch {
			case args[1] == "view":
				return []byte(c.draft + "\n"), nil
			case args[0] == "api" && args[1] == "-H":
				return json.Marshal(map[string]any{"signers": []sigbundle.Signer{c.inRoots}})
			case args[0] == "api" && strings.Contains(args[1], "/compare/main..."+commit):
				return []byte(c.place + "\n"), nil
			case args[0] == "api":
				return []byte(commit + "\n"), nil
			case args[1] == "download":
				dir := args[slices.Index(args, "--dir")+1]
				// The second is what an attempt before this one left.
				return nil, errors.Join(os.WriteFile(filepath.Join(dir, "sovereign-node"), []byte("node"), 0o600),
					os.WriteFile(filepath.Join(dir, release.ManifestName), []byte("old"), 0o600))
			case args[0] == "attestation":
				if c.forged || !slices.Contains(args, commit) || !slices.Contains(args, "refs/tags/"+c.version) {
					return nil, errors.New("no attestation")
				}
			case args[1] == "upload":
				uploaded, _ = os.ReadFile(args[slices.Index(args, "--clobber")+1])
			}
			return nil, nil
		}
		err := publish(&bytes.Buffer{}, key, c.signer, publishOptions{version: c.version, repo: "o/r", extra: []string{extra}, gh: gh,
			in: bufio.NewReader(strings.NewReader(c.answer)), now: time.Now()})
		if (err == nil) != c.done || slices.Contains(calls, "release edit") != c.done || (uploaded != nil) != c.done {
			t.Errorf("%s: %v, calls %q", name, err, calls)
			continue
		}
		if c.done {
			m, err := release.Open(uploaded, []sigbundle.Signer{c.signer})
			if err != nil || len(m.Files) != 2 || m.Commit != commit {
				t.Errorf("%s: %v %+v", name, err, m)
			}
		}
	}
}

func TestADroppedDeviceListIsRecognised(t *testing.T) {
	dir := t.TempDir()
	for content, want := range map[string]bool{
		`{"organization_id":"org","bundle":"","devices":[]}`: true, `{"signers":[]}`: false, "x": false,
	} {
		path := filepath.Join(dir, "devices.json")
		_ = os.WriteFile(path, []byte(content), 0o600)
		if isDeviceExport(path) != want {
			t.Errorf("%s", content)
		}
	}
	now := time.Unix(0, 0).UTC()
	first := signedName(filepath.Join(dir, "devices.json"), now)
	_ = os.WriteFile(first, nil, 0o600)
	if filepath.Base(first) != "devices-signed.json" || signedName(filepath.Join(dir, "devices.json"), now) == first {
		t.Error(first)
	}
}
