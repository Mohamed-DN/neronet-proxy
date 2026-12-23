// Package release says which files belong to a NeroNet release, signed by the owner's release
// key, and lets a client check a file it downloaded before it installs it.
//
// The trusted key is part of the program (roots.json), not of the download: whoever controls
// the console or the download page can replace files and checksums, and cannot replace this.
package release

import (
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"golang.org/x/mod/semver"

	"github.com/sovereign/proxy/v4/pkg/sigbundle"
)

// Context is the purpose a release manifest is signed for.
const Context = "neronet/release-manifest/v1"

// ManifestName is the file a release carries its signed manifest in.
const ManifestName = "neronet-release.json"

var (
	// ErrNoReleaseKey means that this build trusts no release key, so it can check nothing.
	ErrNoReleaseKey = errors.New("this build carries no release key, so it cannot check a release")
	// ErrFile means that a file is not the one the release names.
	ErrFile = errors.New("the file is not the one that was released")
	// ErrOlder means that the release is genuine and older than the version asked for.
	ErrOlder = errors.New("the release is older than the version it would replace")
	// ErrPrerelease means that the release is a version for trying out, and the installed one is not.
	ErrPrerelease = errors.New("the release is a version for trying out")
)

// TestPrefix begins the name of a key made for trying things out.
const TestPrefix = "test-"

// ErrTestKey means that a test key stands where only the owner's may.
var ErrTestKey = errors.New("a test key can sign only a test version, such as v4.1.0-test.1")

func isTest(s sigbundle.Signer) bool { return strings.HasPrefix(strings.ToLower(s.Name), TestPrefix) }

// CheckKey refuses a test key for a version meant for everybody.
func CheckKey(s sigbundle.Signer, version string) error {
	if isTest(s) && semver.Prerelease(version) == "" {
		return fmt.Errorf("%w: key %q, version %s", ErrTestKey, s.Name, version)
	}
	return nil
}

// CheckRoots says whether programs that trust these keys may be released as version. One for everybody needs the
// owner's key, and must not trust a test key, which is not guarded as the owner's is.
func CheckRoots(trusted []sigbundle.Signer, version string) error {
	if !semver.IsValid(version) {
		return fmt.Errorf("the version %q is not of the form v1.2.3", version)
	}
	if len(trusted) == 0 {
		return ErrNoReleaseKey
	}
	for _, s := range trusted {
		if err := CheckKey(s, version); err != nil {
			return err
		}
	}
	return nil
}

// File is one file of a release.
type File struct {
	Name   string `json:"name"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}

// Manifest is what the owner signs.
type Manifest struct {
	Product     string `json:"product"`
	Version     string `json:"version"` // vMAJOR.MINOR.PATCH, with an optional suffix
	Commit      string `json:"commit"`
	CreatedUnix int64  `json:"created_unix"`
	Files       []File `json:"files"`
}

const product = "neronet"

var (
	plainName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._+-]*$`)
	commitRE  = regexp.MustCompile(`^[0-9a-f]{40}$`)
	digestRE  = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

func (m *Manifest) check() error {
	if m.Product != product {
		return errors.New("the manifest is not one of NeroNet")
	}
	if !semver.IsValid(m.Version) {
		return fmt.Errorf("the version %q is not of the form v1.2.3", m.Version)
	}
	if !commitRE.MatchString(m.Commit) {
		return errors.New("the manifest does not name the commit it was built from")
	}
	if len(m.Files) == 0 {
		return errors.New("the manifest names no file")
	}
	seen := map[string]bool{}
	for _, f := range m.Files {
		if !plainName.MatchString(f.Name) || seen[f.Name] || f.Size < 0 || !digestRE.MatchString(f.SHA256) {
			return fmt.Errorf("the manifest has an unusable entry for %q", f.Name)
		}
		seen[f.Name] = true
	}
	return nil
}

// TrustedSigners are the release keys this build trusts.
func TrustedSigners() ([]sigbundle.Signer, error) { return ParseRoots(rootsJSON) }

//go:embed roots.json
var rootsJSON []byte

// ParseRoots reads a list of trusted release keys, in the form of roots.json.
func ParseRoots(data []byte) ([]sigbundle.Signer, error) {
	var roots struct {
		Signers []sigbundle.Signer `json:"signers"`
	}
	if err := json.Unmarshal(data, &roots); err != nil {
		return nil, fmt.Errorf("the trusted release keys cannot be read: %w", err)
	}
	for _, s := range roots.Signers {
		if err := s.Check(); err != nil {
			return nil, fmt.Errorf("release key %q: %w", s.Name, err)
		}
	}
	return roots.Signers, nil
}

// Sign measures files and signs a manifest that names them.
func Sign(key *sigbundle.PrivateKey, version, commit string, created time.Time, paths []string) ([]byte, error) {
	m := Manifest{Product: product, Version: version, Commit: commit, CreatedUnix: created.Unix()}
	for _, path := range paths {
		f, err := measure(path)
		if err != nil {
			return nil, err
		}
		m.Files = append(m.Files, f)
	}
	if err := m.check(); err != nil {
		return nil, err
	}
	payload, err := json.Marshal(m)
	if err != nil {
		return nil, err
	}
	bundle, err := key.Sign(Context, payload)
	if err != nil {
		return nil, err
	}
	return json.MarshalIndent(bundle, "", "  ")
}

// Open checks the signature of a manifest and returns what it says.
func Open(data []byte, trusted []sigbundle.Signer) (*Manifest, error) {
	if len(trusted) == 0 {
		return nil, ErrNoReleaseKey
	}
	bundle, err := sigbundle.Parse(data)
	if err != nil {
		return nil, err
	}
	payload, signer, err := bundle.Verify(Context, trusted)
	if err != nil {
		return nil, err
	}
	var m Manifest
	if err := json.Unmarshal(payload, &m); err != nil {
		return nil, fmt.Errorf("the signed manifest cannot be read: %w", err)
	}
	if err := m.check(); err != nil {
		return nil, err
	}
	if err := CheckKey(*signer, m.Version); err != nil {
		return nil, err
	}
	return &m, nil
}

// CheckFile compares a downloaded file with its entry. The entry is found by the file's
// name, so a genuine file offered under the name of another one is refused.
func (m *Manifest) CheckFile(path string) error {
	name := filepath.Base(path)
	for _, want := range m.Files {
		if want.Name != name {
			continue
		}
		got, err := measure(path)
		if err != nil {
			return err
		}
		if got != want {
			return fmt.Errorf("%w: %s", ErrFile, name)
		}
		return nil
	}
	return fmt.Errorf("%w: release %s has no file named %s", ErrFile, m.Version, name)
}

// CanReplace refuses a genuine release that would take an installation back to an earlier version, with the defects
// fixed since, or from a version for everybody to one for trying out. Those may be signed with a test key.
func (m *Manifest) CanReplace(installed string) error {
	if !semver.IsValid(installed) {
		return fmt.Errorf("the version %q is not of the form v1.2.3", installed)
	}
	if semver.Compare(m.Version, installed) < 0 {
		return fmt.Errorf("%w: %s is before %s", ErrOlder, m.Version, installed)
	}
	if semver.Prerelease(m.Version) != "" && semver.Prerelease(installed) == "" {
		return fmt.Errorf("%w: %s, and %s is installed", ErrPrerelease, m.Version, installed)
	}
	return nil
}

func measure(path string) (File, error) {
	f, err := os.Open(path)
	if err != nil {
		return File{}, err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return File{}, err
	}
	return File{Name: filepath.Base(path), Size: n, SHA256: hex.EncodeToString(h.Sum(nil))}, nil
}
