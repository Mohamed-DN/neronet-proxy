package main

import (
	"path/filepath"
	"testing"

	"github.com/sovereign/proxy/v4/internal/powercut"
)

func TestIdentitySurvivesAPowerCut(t *testing.T) {
	disk := powercut.New(t)
	path := filepath.Join(disk.Dir, "relay-identity")
	made, err := loadOrCreateIdentity(path)
	if err != nil {
		t.Fatal(err)
	}
	disk.Cut()
	if again, err := loadOrCreateIdentity(path); err != nil || again != made {
		t.Fatalf("after the cut: another identity or none: %v", err)
	}
}
