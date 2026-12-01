//go:build !windows

package keystore

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

// platformSecret returns the secret the file key store derives its key from.
//
// Linux: a systemd credential named keystore.secret ($CREDENTIALS_DIRECTORY, set with LoadCredentialEncrypted= or
// LoadCredential=) is used when the unit has one; otherwise a random 32-byte file in dir, created once, mode 0600,
// owned by the user the process runs as.
//
// macOS: the same file, root-only because the daemon runs as root. The System keychain is not used: the Security
// framework needs cgo, which this tree's macOS build (cross-built with CGO off, run unchanged on the runner) does
// not use, and the `security` tool would put the secret on a command line. The file is in the state directory,
// which only root can enter; the keychain is the better home once the daemon is built with cgo.
func platformSecret(dir string) ([]byte, error) {
	if s, err := credentialSecret(); s != nil || err != nil {
		return s, err
	}
	path := filepath.Join(dir, secretFileName)
	for attempt := 0; attempt < 3; attempt++ {
		s, err := readSecretFile(path)
		if err == nil {
			return s, nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
		fresh, err := newSecret()
		if err != nil {
			return nil, err
		}
		if _, err := createOnce(path, fresh); err != nil {
			return nil, fmt.Errorf("creating %s: %w", secretFileName, err)
		}
		// Whether we won or another process did, read it back through the same checks.
	}
	return nil, fmt.Errorf("could not settle on a %s", secretFileName)
}

// credentialSecret reads the systemd credential, if the unit has one. nil, nil means there is none.
func credentialSecret() ([]byte, error) {
	cd := os.Getenv("CREDENTIALS_DIRECTORY")
	if cd == "" {
		return nil, nil
	}
	data, err := os.ReadFile(filepath.Join(cd, secretFileName))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("reading the %s credential: %w", secretFileName, err)
	}
	if len(data) < secretLen {
		return nil, fmt.Errorf("the %s credential is %d bytes, want at least %d", secretFileName, len(data), secretLen)
	}
	return data, nil
}

// readSecretFile reads the secret file and refuses it unless it is a regular file, mode 0600, owned by the
// running user, of the right length: a secret anyone else could read or have written is not a secret.
func readSecretFile(path string) ([]byte, error) {
	fi, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !fi.Mode().IsRegular() {
		return nil, fmt.Errorf("%s is not a regular file", path)
	}
	if fi.Mode().Perm() != 0o600 {
		return nil, fmt.Errorf("%s has mode %04o, want 0600", path, fi.Mode().Perm())
	}
	if !ownedByCurrentUser(fi) {
		return nil, fmt.Errorf("%s is not owned by the user running this process", path)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	if len(data) != secretLen {
		return nil, fmt.Errorf("%s is %d bytes, want %d", path, len(data), secretLen)
	}
	return data, nil
}

func ownedByCurrentUser(fi os.FileInfo) bool {
	st, ok := fi.Sys().(*syscall.Stat_t)
	return ok && int(st.Uid) == os.Geteuid()
}
