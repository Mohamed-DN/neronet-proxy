package main

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// What a program is started with is public on the machine, and a file in this folder is not.
func TestTheKeyOfTheGuideIsOnlyInAPrivateFile(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	const address = "http://127.0.0.1:4711/#k=0123456789abcdef"
	folder, page, err := doorway(address)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.RemoveAll(folder) }()
	if strings.Contains(page, "0123456789abcdef") || filepath.Dir(page) != folder {
		t.Errorf("page %q", page)
	}
	body, err := os.ReadFile(page)
	if err != nil || !strings.Contains(string(body), address) {
		t.Errorf("%q, %v", body, err)
	}
	if runtime.GOOS == "windows" {
		return // the temporary folder belongs to the account
	}
	for path, want := range map[string]os.FileMode{folder: 0o700, page: 0o600} {
		if s, err := os.Stat(path); err != nil || s.Mode().Perm() != want {
			t.Errorf("%s: %v, %v", path, s.Mode(), err)
		}
	}
}
