package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"os"

	"golang.org/x/mod/semver"

	"github.com/sovereign/proxy/v4/pkg/release"
	"github.com/sovereign/proxy/v4/pkg/sigbundle"
)

// verifyDownload checks files a person downloaded against the signed list of a release. It
// asks neither the service nor the console: the console may be what replaced the file.
func verifyDownload(args []string, trusted []sigbundle.Signer) (string, error) {
	fs := flag.NewFlagSet("verify", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	installed := fs.String("installed", "", "the version installed now: an older release is refused")
	if err := fs.Parse(args); err != nil {
		return "", err
	}
	if fs.NArg() < 2 {
		return "", errors.New("name the signed list (" + release.ManifestName + ") and at least one file")
	}
	data, err := os.ReadFile(fs.Arg(0))
	if err != nil {
		return "", err
	}
	m, err := release.Open(data, trusted)
	if err != nil {
		return "", err
	}
	if *installed != "" {
		if err := m.CanReplace(*installed); err != nil {
			return "", err
		}
	}
	for _, file := range fs.Args()[1:] {
		if err := m.CheckFile(file); err != nil {
			return "", err
		}
	}
	said := fmt.Sprintf("genuine: %d file(s) of NeroNet %s", fs.NArg()-1, m.Version)
	if semver.Prerelease(m.Version) != "" {
		said += ", a version for trying out"
	}
	return said, nil
}
