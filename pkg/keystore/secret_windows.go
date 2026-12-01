//go:build windows

package keystore

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// platformSecret returns the secret the file key store derives its key from: 32 random bytes, protected with
// DPAPI in machine scope (the service runs as SYSTEM, and a per-user blob would not open for another account),
// kept in dir. The state directory's ACL admits only SYSTEM and Administrators; the blob is what is on disk.
func platformSecret(dir string) ([]byte, error) {
	path := filepath.Join(dir, secretFileName)
	for attempt := 0; attempt < 3; attempt++ {
		blob, err := os.ReadFile(path)
		if err == nil {
			s, err := dpapiUnprotect(blob, secretEntropy)
			if err != nil {
				return nil, fmt.Errorf("opening %s: %w", secretFileName, err)
			}
			if len(s) != secretLen {
				return nil, fmt.Errorf("%s holds %d bytes, want %d", secretFileName, len(s), secretLen)
			}
			return s, nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
		fresh, err := newSecret()
		if err != nil {
			return nil, err
		}
		enc, err := dpapiProtect(fresh, secretEntropy, true)
		if err != nil {
			return nil, fmt.Errorf("protecting the keystore secret: %w", err)
		}
		if _, err := createOnce(path, enc); err != nil {
			return nil, fmt.Errorf("creating %s: %w", secretFileName, err)
		}
	}
	return nil, fmt.Errorf("could not settle on a %s", secretFileName)
}

func ownedByCurrentUser(os.FileInfo) bool { return true }
