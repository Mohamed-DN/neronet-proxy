package keystore

import (
	"crypto/rand"
	"errors"
	"fmt"
	"os"
)

const (
	// secretFileName is the file the platform secret lives in, inside the key store's directory (the state
	// directory's keys folder, which is on the persistent volume with the keys and never in an image).
	secretFileName = "keystore.secret"
	secretLen      = 32
)

// newSecret returns secretLen random bytes from the operating system's generator.
func newSecret() ([]byte, error) {
	s := make([]byte, secretLen)
	if _, err := rand.Read(s); err != nil {
		return nil, fmt.Errorf("generating the keystore secret: %w", err)
	}
	return s, nil
}

// createOnce writes data to path with mode 0600 only if path does not exist, and reports whether it did. The
// bytes are written and synced to a private temporary file first and then linked into place, so a reader never
// sees a half-written secret and two processes starting together agree on one value: the loser gets false and
// reads the winner's file. Where the file system cannot hard link, the file is created with O_EXCL directly.
func createOnce(path string, data []byte) (bool, error) {
	tmp := fmt.Sprintf("%s.tmp.%d", path, randInt())
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return false, err
	}
	cleanup := func() { _ = f.Close(); _ = os.Remove(tmp) }
	if _, err := f.Write(data); err != nil {
		cleanup()
		return false, err
	}
	if err := f.Sync(); err != nil {
		cleanup()
		return false, err
	}
	_ = f.Close()
	defer os.Remove(tmp)
	err = os.Link(tmp, path)
	if err == nil {
		return true, nil
	}
	if errors.Is(err, os.ErrExist) {
		return false, nil
	}
	// No hard links here: create the final name exclusively instead.
	g, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if errors.Is(err, os.ErrExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if _, err := g.Write(data); err != nil {
		_ = g.Close()
		_ = os.Remove(path)
		return false, err
	}
	if err := g.Sync(); err != nil {
		_ = g.Close()
		_ = os.Remove(path)
		return false, err
	}
	return true, g.Close()
}
