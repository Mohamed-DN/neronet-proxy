package serversetup

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestOneProgramForOneFolder(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "server")
	first, err := Take(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := first.Tell("http://127.0.0.1:1/#key"); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(filepath.Join(dir, pageFile)); err != nil || (os.PathSeparator == '/' && info.Mode().Perm() != 0o600) {
		t.Fatal(info, err)
	}
	if _, err := Take(dir); !errors.Is(err, ErrOpenAlready) {
		t.Fatalf("a second program took the folder: %v", err)
	}
	if at := OpenAt(dir); at != "http://127.0.0.1:1/#key" {
		t.Fatalf("the second one does not find the page: %q", at)
	}
	first.Release()
	if at := OpenAt(dir); at != "" {
		t.Fatalf("the page of a program that ended: %q", at)
	}
	next, err := Take(dir)
	if err != nil {
		t.Fatal(err)
	}
	next.Release()
}

func TestAProgramAtWorkDoesNotHandOver(t *testing.T) {
	i := &Installer{busy: true}
	var p *Problem
	if err := i.Rest(); !errors.As(err, &p) || p.Code != "busy" {
		t.Fatal(err)
	}
	i.Resume()
	if err := i.Rest(); err != nil {
		t.Fatal(err)
	}
	if err := i.Rest(); err == nil {
		t.Fatal("it still takes work after it has given the server away")
	}
}
