//go:build windows

package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestStateDirOfReadsTheServiceCommandLine(t *testing.T) {
	cases := map[string]string{
		`"C:\Program Files\NeroNet\neronet-appd.exe" -control-url http://x -state-dir "D:\my state\app" -owner-sid S-1-5-21-1`: `D:\my state\app`,
		`"C:\Program Files\NeroNet\neronet-appd.exe" -state-dir=E:\n -owner-sid S-1-5-21-1`:                                    `E:\n`,
	}
	for line, want := range cases {
		if got, ok := stateDirOf(line); !ok || got != want {
			t.Errorf("%s: got %q %v, want %q", line, got, ok, want)
		}
	}
	if _, ok := stateDirOf(`"C:\Program Files\NeroNet\neronet-appd.exe" -control-url http://x`); ok {
		t.Error("a command line without -state-dir named one")
	}
}

func TestPurgeStateDirDeletesTheAppsDirectoryAndRefusesAnythingElse(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "NeroNet", "app")
	if err := os.MkdirAll(filepath.Join(dir, "keys"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "keys", "k"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := purgeStateDir(dir); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "NeroNet")); !os.IsNotExist(err) {
		t.Errorf("the state directory and its empty parent should be gone: %v", err)
	}
	for _, bad := range []string{`C:\`, `C:\Windows`, `relative\dir`, ``} {
		if err := purgeStateDir(bad); err == nil {
			t.Errorf("purgeStateDir(%q) did not refuse", bad)
		}
	}
}
