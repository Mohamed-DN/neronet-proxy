package main

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/release"
	"github.com/sovereign/proxy/v4/pkg/sigbundle"
)

func TestVerifyDownload(t *testing.T) {
	key, err := sigbundle.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	trusted := []sigbundle.Signer{key.Signer("test")}
	dir := t.TempDir()
	file, list := filepath.Join(dir, "neronet.deb"), filepath.Join(dir, release.ManifestName)
	write := func(path string, data []byte) {
		if err := os.WriteFile(path, data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write(file, []byte("genuine"))
	signed, err := release.Sign(key, "v4.1.0", "0123456789abcdef0123456789abcdef01234567", time.Now(), []string{file})
	if err != nil {
		t.Fatal(err)
	}
	write(list, signed)

	if _, err := verifyDownload([]string{"-installed", "v4.0.0", list, file}, trusted); err != nil {
		t.Fatal(err)
	}
	if _, err := verifyDownload([]string{"-installed", "v4.2.0", list, file}, trusted); !errors.Is(err, release.ErrOlder) {
		t.Fatalf("an older release: want ErrOlder, got %v", err)
	}
	if _, err := verifyDownload([]string{list}, trusted); err == nil {
		t.Fatal("no file was named and nothing was refused")
	}
	if _, err := verifyDownload([]string{list, file}, nil); !errors.Is(err, release.ErrNoReleaseKey) {
		t.Fatalf("without a trusted key: want ErrNoReleaseKey, got %v", err)
	}
	for version, want := range map[string]string{"v4.1.0": "", "v4.2.0-test.1": ", a version for trying out"} {
		signed, err := release.Sign(key, version, "0123456789abcdef0123456789abcdef01234567", time.Now(), []string{file})
		if err != nil {
			t.Fatal(err)
		}
		write(list, signed)
		said, err := verifyDownload([]string{list, file}, trusted)
		if err != nil || said != "genuine: 1 file(s) of NeroNet "+version+want {
			t.Fatalf("%s: %q, %v", version, said, err)
		}
	}
	write(file, []byte("altered"))
	if _, err := verifyDownload([]string{list, file}, trusted); !errors.Is(err, release.ErrFile) {
		t.Fatalf("an altered file: want ErrFile, got %v", err)
	}
}
