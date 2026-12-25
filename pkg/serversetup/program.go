package serversetup

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"

	"github.com/sovereign/proxy/v4/internal/durable"
	"github.com/sovereign/proxy/v4/pkg/release"
)

// maxProgram is well above what the program weighs.
const maxProgram = 200 << 20

// replaceProgram puts the program of a signed release where this one is and returns its path. The old one stays beside
// it, with ".old" at the end: Windows does not delete a program that is running.
func replaceProgram(ctx context.Context, from release.Source, m *release.Manifest) (string, error) {
	self, err := os.Executable()
	if err != nil {
		return "", err
	}
	if self, err = filepath.EvalSymlinks(self); err != nil {
		return "", err
	}
	return replaceAt(ctx, from, m, self)
}

func replaceAt(ctx context.Context, from release.Source, m *release.Manifest, self string) (string, error) {
	// A folder that only this user can enter, on the same disk: nobody can exchange the file after it was checked.
	dir, err := os.MkdirTemp(filepath.Dir(self), ".neronet-update-")
	if err != nil {
		return "", err
	}
	defer func() { _ = os.RemoveAll(dir) }()
	name := "neronet-server-v{version}-" + runtime.GOOS + "-" + runtime.GOARCH
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	fresh, err := from.Fetch(ctx, m, release.Download{Name: name, Dir: dir, MaxBytes: maxProgram})
	if err != nil {
		return "", err
	}
	if err := os.Chmod(fresh, 0o755); err != nil {
		return "", err
	}
	old := self + ".old"
	_ = os.Remove(old)
	if err := os.Rename(self, old); err != nil {
		return "", err
	}
	if err := durable.Rename(fresh, self); err != nil {
		return "", errors.Join(err, os.Rename(old, self))
	}
	return self, nil
}
