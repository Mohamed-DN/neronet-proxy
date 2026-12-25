package keystore

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sync"

	"golang.org/x/crypto/hkdf"
)

const (
	saltFileName = ".keystore_salt"
	saltSize     = 32
	backendFile  = "secure_file_0600"

	// migratedMarker says every key file is in the current format, so the machine-name derivation of the old
	// store is never computed again for this store.
	migratedMarker = ".keystore_v2"
)

// fileMagic starts every key file written since the secret became random. An older file is nonce||ciphertext
// with no header.
var fileMagic = []byte{'N', 'K', 'S', '2'}

// FileKeyStore implements KeyStore using AES-256-GCM encrypted files with strict 0600 permissions.
type FileKeyStore struct {
	dir    string
	mu     sync.RWMutex
	encKey []byte
	// legacyKey is the key the old store derived from the machine's name. It is set only while files in the old
	// format remain, to open them once and rewrite them under encKey; after that it is nil, for good.
	legacyKey []byte
}

// NewFileKeyStore initializes a secure file-based keystore in the specified directory. The encryption key is
// derived from a random 32-byte secret that the platform protects (see platformSecret), never from the machine's
// name. A store written by an earlier version, which did use the machine's name, is opened with that derivation
// once, and each key is rewritten under the new secret the first time it is read.
func NewFileKeyStore(dir string) (*FileKeyStore, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("creating keystore directory: %w", err)
	}
	secret, err := platformSecret(dir)
	if err != nil {
		return nil, fmt.Errorf("keystore secret: %w", err)
	}
	return openFileKeyStore(dir, secret, true)
}

// NewFileKeyStoreWithSecret is NewFileKeyStore with the secret the encryption key is derived from chosen by the
// caller. A host that has a better place for a secret (the Android app keeps one wrapped by the Android
// Keystore) hands it over here; an empty secret means the platform's own, as in NewFileKeyStore.
func NewFileKeyStoreWithSecret(dir string, secret []byte) (*FileKeyStore, error) {
	if len(secret) == 0 {
		return NewFileKeyStore(dir)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("creating keystore directory: %w", err)
	}
	return openFileKeyStore(dir, secret, false)
}

// openFileKeyStore derives the key. machineLegacy says the files already there, if any, may have been written by
// the version that derived its key from the machine's name.
func openFileKeyStore(dir string, secret []byte, machineLegacy bool) (*FileKeyStore, error) {
	// Read or generate the salt
	saltPath := filepath.Join(dir, saltFileName)
	salt, err := os.ReadFile(saltPath)
	if err == nil && len(salt) != saltSize {
		// Cut short by a power loss at the first start. While no key was sealed with it, it can be made again.
		if keys, globErr := filepath.Glob(filepath.Join(dir, "*.key")); globErr == nil && len(keys) == 0 {
			err = os.ErrNotExist
		}
	}
	if os.IsNotExist(err) {
		salt = make([]byte, saltSize)
		if _, err := rand.Read(salt); err != nil {
			return nil, fmt.Errorf("generating keystore salt: %w", err)
		}
		if err := atomicWrite(saltPath, salt); err != nil {
			return nil, fmt.Errorf("persisting keystore salt: %w", err)
		}
	} else if err != nil {
		return nil, fmt.Errorf("reading keystore salt: %w", err)
	}

	encKey, err := deriveKey(secret, salt)
	if err != nil {
		return nil, err
	}
	fs := &FileKeyStore{dir: dir, encKey: encKey}

	if machineLegacy {
		if _, err := os.Stat(filepath.Join(dir, migratedMarker)); err == nil {
			return fs, nil
		}
		if legacyFiles(dir) == 0 {
			// Nothing in the old format (a new installation, or a finished migration): never derive the old key.
			if err := fs.markMigrated(); err != nil {
				return nil, err
			}
			return fs, nil
		}
		if fs.legacyKey, err = deriveKey(legacyMachineSecret(), salt); err != nil {
			return nil, err
		}
	}
	return fs, nil
}

// deriveKey derives the AES-256-GCM encryption key via HKDF-SHA256.
func deriveKey(secret, salt []byte) ([]byte, error) {
	h := hkdf.New(sha256.New, secret, salt, []byte("NeroNet-Keystore-v4-Binding"))
	k := make([]byte, 32)
	if _, err := io.ReadFull(h, k); err != nil {
		return nil, fmt.Errorf("deriving keystore key: %w", err)
	}
	return k, nil
}

// legacyFiles counts the key files that are not in the current format.
func legacyFiles(dir string) int {
	names, _ := filepath.Glob(filepath.Join(dir, "*.key"))
	n := 0
	for _, name := range names {
		f, err := os.Open(name)
		if err != nil {
			n++
			continue
		}
		head := make([]byte, len(fileMagic))
		if _, err := io.ReadFull(f, head); err != nil || !bytes.Equal(head, fileMagic) {
			n++
		}
		_ = f.Close()
	}
	return n
}

// markMigrated records that no key file is in the old format and drops the old key.
func (fs *FileKeyStore) markMigrated() error {
	if err := atomicWrite(filepath.Join(fs.dir, migratedMarker), []byte("2\n")); err != nil {
		return fmt.Errorf("recording the keystore migration: %w", err)
	}
	fs.legacyKey = nil
	return nil
}

func (fs *FileKeyStore) BackendType() string {
	return backendFile
}

func (fs *FileKeyStore) keyPath(alias string) string {
	hasher := sha256.Sum256([]byte(alias))
	filename := fmt.Sprintf("%x.key", hasher[:16])
	return filepath.Join(fs.dir, filename)
}

// StoreKey encrypts and atomically writes the key with 0600 permissions.
func (fs *FileKeyStore) StoreKey(alias string, key []byte) error {
	fs.mu.Lock()
	defer fs.mu.Unlock()
	return fs.storeLocked(alias, key)
}

func (fs *FileKeyStore) storeLocked(alias string, key []byte) error {
	ct, err := seal(fs.encKey, alias, key)
	if err != nil {
		return err
	}
	return atomicWrite(fs.keyPath(alias), append(append([]byte{}, fileMagic...), ct...))
}

func seal(encKey []byte, alias string, key []byte) ([]byte, error) {
	block, err := aes.NewCipher(encKey)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	// Additional data binds ciphertext to alias
	return gcm.Seal(nonce, nonce, key, []byte(alias)), nil
}

func openSealed(encKey []byte, alias string, data []byte) ([]byte, error) {
	block, err := aes.NewCipher(encKey)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	n := gcm.NonceSize()
	if len(data) < n {
		return nil, ErrTamperedKey
	}
	pt, err := gcm.Open(nil, data[:n], data[n:], []byte(alias))
	if err != nil {
		return nil, ErrTamperedKey
	}
	return pt, nil
}

// atomicWrite writes data to path with mode 0600 through a temporary file that is synced, then renamed.
func atomicWrite(path string, data []byte) error {
	tmpPath := fmt.Sprintf("%s.tmp.%d", path, randInt())
	f, err := os.OpenFile(tmpPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	// The new name is on the disk only once the directory is. Not every system can do this, and the file is there.
	if d, err := os.Open(filepath.Dir(path)); err == nil {
		_ = d.Sync()
		_ = d.Close()
	}
	return nil
}

// LoadKey reads and decrypts the key, verifying its integrity and permissions. A key still in the format of the
// old machine-name store is opened with the old derivation and rewritten under the new secret.
func (fs *FileKeyStore) LoadKey(alias string) ([]byte, error) {
	fs.mu.Lock()
	defer fs.mu.Unlock()

	targetPath := fs.keyPath(alias)
	info, err := os.Stat(targetPath)
	if os.IsNotExist(err) {
		return nil, ErrKeyNotFound
	}
	if err != nil {
		return nil, err
	}

	// Enforce strict file permissions on POSIX systems
	if runtime.GOOS != "windows" {
		mode := info.Mode().Perm()
		if mode&0o077 != 0 {
			return nil, fmt.Errorf("%w: current mode %04o exceeds 0600", ErrPermissionDenied, mode)
		}
	}

	data, err := os.ReadFile(targetPath)
	if err != nil {
		return nil, err
	}

	if bytes.HasPrefix(data, fileMagic) {
		if pt, err := openSealed(fs.encKey, alias, data[len(fileMagic):]); err == nil {
			return pt, nil
		}
		if fs.legacyKey == nil {
			return nil, ErrTamperedKey
		}
		// Else: an old-format file whose random nonce happens to start like the header, tried below.
	}
	// The old format. With a secret the caller chose (Android) the key is the same one; with the platform's
	// secret it is the machine-name one, and only while the migration is unfinished.
	pt, err := openSealed(fs.encKey, alias, data)
	if err != nil && fs.legacyKey != nil {
		pt, err = openSealed(fs.legacyKey, alias, data)
	}
	if err != nil {
		return nil, ErrTamperedKey
	}
	if err := fs.storeLocked(alias, pt); err != nil {
		return nil, fmt.Errorf("rewriting the key under the new secret: %w", err)
	}
	if fs.legacyKey != nil && legacyFiles(fs.dir) == 0 {
		if err := fs.markMigrated(); err != nil {
			return nil, err
		}
	}
	return pt, nil
}

// DeleteKey zeroes out the key file before removing it (crypto-shredding).
func (fs *FileKeyStore) DeleteKey(alias string) error {
	fs.mu.Lock()
	defer fs.mu.Unlock()

	targetPath := fs.keyPath(alias)
	info, err := os.Stat(targetPath)
	if os.IsNotExist(err) {
		return nil // idempotent deletion
	}
	if err != nil {
		return err
	}

	// Overwrite with zeroes
	zeroes := make([]byte, info.Size())
	_ = os.WriteFile(targetPath, zeroes, 0o600)

	if err := os.Remove(targetPath); err != nil {
		return err
	}
	if fs.legacyKey != nil && legacyFiles(fs.dir) == 0 {
		return fs.markMigrated()
	}
	return nil
}

// legacyMachineSecret is what the first versions derived the key from: the machine's id or its name. It is
// guessable, so it is used only to open a store that was written that way, once.
func legacyMachineSecret() []byte {
	for _, p := range []string{"/etc/machine-id", "/var/lib/dbus/machine-id"} {
		if data, err := os.ReadFile(p); err == nil && len(data) > 0 {
			return data
		}
	}
	hostname, _ := os.Hostname()
	return []byte(hostname + runtime.GOOS + runtime.GOARCH)
}

func randInt() int64 {
	var b [8]byte
	_, _ = rand.Read(b[:])
	var val int64
	for i := 0; i < 8; i++ {
		val = (val << 8) | int64(b[i])
	}
	if val < 0 {
		return -val
	}
	return val
}
