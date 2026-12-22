package main

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

// The owner's whole path: key, public half, signed release, check, and a file changed after.
func TestKeygenSignVerify(t *testing.T) {
	dir := t.TempDir()
	at := func(name string) string { return filepath.Join(dir, name) }
	put := func(name, content string) {
		if err := os.WriteFile(at(name), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	put("pass", "correct horse battery\nsecond line\n")
	put("neronet.deb", "genuine")

	var public bytes.Buffer
	if err := run([]string{"keygen", "-name", "owner", "-out", at("k"), "-passphrase-file", at("pass")}, &public); err != nil {
		t.Fatal(err)
	}
	if err := run([]string{"keygen", "-name", "owner", "-out", at("k"), "-passphrase-file", at("pass")}, &bytes.Buffer{}); err == nil {
		t.Fatal("an existing key was replaced")
	}
	var again bytes.Buffer
	if err := run([]string{"public", "-key", at("k"), "-passphrase-file", at("pass")}, &again); err != nil || again.String() != public.String() {
		t.Fatalf("the public half differs: %v", err)
	}
	put("k.pub", public.String())
	if err := run([]string{"release", "-key", at("k"), "-passphrase-file", at("pass"), "-version", "v4.1.0",
		"-commit", "0123456789abcdef0123456789abcdef01234567", "-out", at("m.json"), at("neronet.deb")}, &bytes.Buffer{}); err != nil {
		t.Fatal(err)
	}
	check := []string{"verify", "-trust", at("k.pub"), "-manifest", at("m.json"), at("neronet.deb")}
	if err := run(check, &bytes.Buffer{}); err != nil {
		t.Fatal(err)
	}
	put("neronet.deb", "altered")
	if err := run(check, &bytes.Buffer{}); err == nil {
		t.Fatal("an altered file passed")
	}
}
