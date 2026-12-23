package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"golang.org/x/mod/semver"

	"github.com/sovereign/proxy/v4/pkg/release"
	"github.com/sovereign/proxy/v4/pkg/sigbundle"
)

const (
	repository      = "Mohamed-DN/neronet-proxy"
	releaseWorkflow = ".github/workflows/release.yml"
)

type publishOptions struct {
	version, repo string
	extra         []string // packages the release workflow does not build
	gh            func(args ...string) ([]byte, error)
	in            *bufio.Reader
	now           time.Time
}

// runGH runs GitHub's own program, with the sign-in the owner has there. This one never sees a password or a token.
func runGH(args ...string) ([]byte, error) {
	cmd := exec.Command("gh", args...)
	var out, problem bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &problem
	err := cmd.Run()
	if errors.Is(err, exec.ErrNotFound) {
		return nil, errors.New("this needs GitHub's program gh, signed in: https://cli.github.com")
	}
	if err != nil {
		return nil, fmt.Errorf("gh %s: %w: %s", args[0], err, strings.TrimSpace(problem.String()))
	}
	return out.Bytes(), nil
}

// publish takes the draft the release workflow left, checks where each file was built, signs the list and publishes.
// It stops at the first thing that is not as it should be, and publishes only after a yes.
func publish(out io.Writer, key *sigbundle.PrivateKey, signer sigbundle.Signer, o publishOptions) error {
	if !semver.IsValid(o.version) {
		return fmt.Errorf("the version %q is not of the form v1.2.3", o.version)
	}
	if err := release.CheckKey(signer, o.version); err != nil {
		return err
	}
	state, err := o.gh("release", "view", o.version, "--repo", o.repo, "--json", "isDraft", "--jq", ".isDraft")
	if err != nil {
		return err
	}
	if strings.TrimSpace(string(state)) != "true" {
		return fmt.Errorf("release %s is published already", o.version)
	}
	sha, err := o.gh("api", "repos/"+o.repo+"/commits/refs/tags/"+o.version, "--jq", ".sha")
	if err != nil {
		return err
	}
	commit := strings.TrimSpace(string(sha))

	place, err := o.gh("api", "repos/"+o.repo+"/compare/main..."+commit, "--jq", ".status")
	if err != nil {
		return err
	}
	if s := strings.TrimSpace(string(place)); s != "identical" && s != "behind" {
		return fmt.Errorf("the commit of %s is not on main", o.version)
	}

	// Programs built from this commit check with the keys in it. Without this key they would refuse their own release.
	roots, err := o.gh("api", "-H", "Accept: application/vnd.github.raw+json", "repos/"+o.repo+"/contents/pkg/release/roots.json?ref="+commit)
	if err != nil {
		return err
	}
	trusted, err := release.ParseRoots(roots)
	if err != nil {
		return err
	}
	if !slices.ContainsFunc(trusted, func(s sigbundle.Signer) bool { return s.ID() == signer.ID() }) {
		return fmt.Errorf("the programs of %s do not know the key %q: add its public half to pkg/release/roots.json and tag again", o.version, signer.Name)
	}
	if err := release.CheckRoots(trusted, o.version); err != nil {
		return err
	}

	dir, err := os.MkdirTemp("", "neronet-release-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	if _, err := o.gh("release", "download", o.version, "--repo", o.repo, "--dir", dir); err != nil {
		return err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	replaced := map[string]bool{release.ManifestName: true} // left by an earlier attempt
	for _, f := range o.extra {
		replaced[filepath.Base(f)] = true
	}
	var files []string
	for _, e := range entries {
		if replaced[e.Name()] {
			continue
		}
		path := filepath.Join(dir, e.Name())
		if _, err := o.gh("attestation", "verify", path, "--repo", o.repo, "--signer-workflow", o.repo+"/"+releaseWorkflow,
			"--source-ref", "refs/tags/"+o.version, "--source-digest", commit); err != nil {
			return fmt.Errorf("%s was not built by the release workflow from %s: %w", e.Name(), o.version, err)
		}
		fmt.Fprintf(out, "  built by GitHub from %s  %s\n", o.version, e.Name())
		files = append(files, path)
	}
	if len(files) == 0 {
		return fmt.Errorf("the draft of %s has no files", o.version)
	}
	for _, f := range o.extra {
		fmt.Fprintf(out, "  from THIS computer      %s\n", f)
	}
	data, err := release.Sign(key, o.version, commit, o.now, append(files, o.extra...))
	if err != nil {
		return err
	}
	fmt.Fprintf(out, "NeroNet %s, commit %s, %d file(s), key %q.\nEverybody will be able to download it. Type yes to publish: ",
		o.version, commit, len(files)+len(o.extra), signer.Name)
	line, _ := o.in.ReadString('\n')
	if strings.TrimSpace(line) != "yes" {
		return errors.New("nothing was published")
	}
	manifest := filepath.Join(dir, release.ManifestName)
	if err := os.WriteFile(manifest, data, 0o600); err != nil {
		return err
	}
	if _, err := o.gh(append([]string{"release", "upload", o.version, "--repo", o.repo, "--clobber", manifest}, o.extra...)...); err != nil {
		return err
	}
	edit := []string{"release", "edit", o.version, "--repo", o.repo, "--draft=false"}
	if semver.Prerelease(o.version) != "" {
		edit = append(edit, "--prerelease")
	}
	if _, err := o.gh(edit...); err != nil {
		return err
	}
	fmt.Fprintf(out, "Published: https://github.com/%s/releases/tag/%s\n", o.repo, o.version)
	return nil
}

// addRoot puts a public key into the list programs are built with.
func addRoot(rootsPath, publicPath string) error {
	data, err := os.ReadFile(rootsPath)
	if err != nil {
		return err
	}
	trusted, err := release.ParseRoots(data)
	if err != nil {
		return err
	}
	public, err := os.ReadFile(publicPath)
	if err != nil {
		return err
	}
	var signer sigbundle.Signer
	if err := json.Unmarshal(public, &signer); err != nil {
		return fmt.Errorf("%s is not a public key: %w", publicPath, err)
	}
	if err := signer.Check(); err != nil {
		return err
	}
	if slices.ContainsFunc(trusted, func(s sigbundle.Signer) bool { return s.ID() == signer.ID() }) {
		return errors.New("that key is there already")
	}
	next, err := json.MarshalIndent(map[string]any{"signers": append(trusted, signer)}, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(rootsPath, append(next, '\n'), 0o644)
}
