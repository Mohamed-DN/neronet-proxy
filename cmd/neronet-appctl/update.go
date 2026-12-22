package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"

	"github.com/sovereign/proxy/v4/pkg/release"
)

// maxPackage is well above any package of NeroNet and well below a full disk.
const maxPackage = 1 << 30

// update says whether a newer release exists and, given a file name, downloads that file. It installs nothing.
func update(ctx context.Context, from release.Source, args []string) (string, error) {
	fs := flag.NewFlagSet("update", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	installed := fs.String("installed", "", "the version installed now")
	name := fs.String("file", "", "the package to download; {version} stands for the new version")
	dir := fs.String("dir", ".", "where to put it")
	if err := fs.Parse(args); err != nil {
		return "", err
	}
	if *installed == "" || fs.NArg() > 0 {
		return "", errors.New("name the installed version with -installed vX.Y.Z")
	}
	m, err := from.Newer(ctx, *installed)
	if errors.Is(err, release.ErrNotNewer) {
		return "up to date: " + *installed, nil
	}
	if err != nil {
		return "", err
	}
	if *name == "" {
		return "available: " + m.Version, nil
	}
	path, err := from.Fetch(ctx, m, release.Download{Name: *name, Dir: *dir, MaxBytes: maxPackage})
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("genuine: %s of NeroNet %s", path, m.Version), nil
}
