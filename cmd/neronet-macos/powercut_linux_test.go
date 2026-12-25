package main

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/sovereign/proxy/v4/internal/powercut"
)

func TestProfileSurvivesAPowerCut(t *testing.T) {
	disk := powercut.New(t)
	path := filepath.Join(disk.Dir, "neronet.conf")
	if err := writeFile(path, []byte("profile"), 0o600); err != nil {
		t.Fatal(err)
	}
	disk.Cut()
	if got, err := os.ReadFile(path); err != nil || string(got) != "profile" {
		t.Fatalf("after the cut: %q, %v", got, err)
	}
}
