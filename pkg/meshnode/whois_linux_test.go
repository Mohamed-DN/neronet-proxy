package meshnode

import (
	"context"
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
