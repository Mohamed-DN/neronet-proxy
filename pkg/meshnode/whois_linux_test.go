package meshnode

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestWhoisSocketForTheOwnerOfTheApp(t *testing.T) {
	if os.Getuid() != 0 {
		t.Skip("needs root to give a file away")
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	path := filepath.Join(t.TempDir(), "s")
	if err := serveWhois(ctx, newWhoisState(), path, "", 4242); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if owner := info.Sys().(*syscall.Stat_t).Uid; owner != 4242 || info.Mode().Perm() != 0o600 {
		t.Fatalf("given to %d with %v", owner, info.Mode())
	}
}

// A service that may not call chown can still give its socket away, in a directory that gives its group.
func TestTheSocketTakesTheGroupOfItsDirectory(t *testing.T) {
	if os.Getuid() != 0 {
		t.Skip("only root can give a directory to a group it is not in")
	}
	dir := t.TempDir()
	if err := errors.Join(os.Chown(dir, -1, 1), os.Chmod(dir, 0o750|os.ModeSetgid)); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "s")
	ln, err := listenWhois(path, "1", 0)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	if !hasGroup(path, 1) || hasGroup(path, 2) {
		t.Error("the socket did not take the group of the directory")
	}
}
