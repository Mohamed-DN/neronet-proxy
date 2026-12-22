//go:build linux

package keystore

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/google/go-tpm/tpm2"
	"github.com/google/go-tpm/tpm2/transport"
	"github.com/google/go-tpm/tpm2/transport/linuxtpm"
)

const (
	backendTPM = "linux_tpm2"

	// sealedSecretFileName holds the store's secret as an object only this machine's TPM
	// can open. While it exists the store is a TPM store, whatever the options say.
	sealedSecretFileName = "keystore.secret.tpm"

	// namedTPMDir is where earlier versions kept a plain file store on a machine with a
	// TPM device, under the name linux_tpm2. Nothing in it was sealed.
	namedTPMDir = "tpm_sealed"
)

type openTPM func() (transport.TPMCloser, error)

// TPMKeyStore is a file store whose secret is sealed by the TPM 2.0 of this machine: the
// files copied to another machine do not open.
//
// The secret is not bound to a boot state (no PCR policy): a kernel or firmware update must
// not cost the device its identity. So it protects a copied disk or backup, not a machine
// that someone else starts, and not against root on the running machine. Clearing the TPM
// loses the keys for good.
type TPMKeyStore struct{ *FileKeyStore }

// BackendType names the store for what it does, unlike the file store it is built on.
func (t *TPMKeyStore) BackendType() string { return backendTPM }

// NewTPMKeyStore opens the store in dir sealed by this machine's TPM, creating it or
// sealing the secret of the file store already there. It fails where there is no usable TPM.
func NewTPMKeyStore(dir string) (*TPMKeyStore, error) {
	ks, err := openLinuxStore(dir, true, machineTPM)
	if err != nil {
		return nil, err
	}
	return ks.(*TPMKeyStore), nil
}

func machineTPM() (transport.TPMCloser, error) {
	var last error
	for _, path := range []string{"/dev/tpmrm0", "/dev/tpm0"} {
		t, err := linuxtpm.Open(path)
		if err == nil {
			return t, nil
		}
		if last == nil || !errors.Is(err, os.ErrNotExist) {
			last = err
		}
	}
	return nil, last
}

// newDefaultLinuxStore is the store a Linux device uses unless it asks for the TPM.
func newDefaultLinuxStore(dir string) (KeyStore, error) {
	return openLinuxStore(dir, false, machineTPM)
}

// openLinuxStore opens the store in dir. A secret sealed earlier is opened with the TPM or
// not at all: starting an empty store instead would give the device a new identity and hide
// why.
func openLinuxStore(dir string, seal bool, open openTPM) (KeyStore, error) {
	// Which of the two directories an earlier version used depended on whether the TPM
	// device opened that day, so a device may have keys in both: the last used one is its own.
	if named := filepath.Join(dir, namedTPMDir); lastKeyWritten(named).After(lastKeyWritten(dir)) {
		dir = named
	}
	if !seal {
		_, err := os.Lstat(filepath.Join(dir, sealedSecretFileName))
		if errors.Is(err, os.ErrNotExist) {
			return NewFileKeyStore(dir)
		}
		if err != nil {
			return nil, err
		}
	}
	return openTPMStore(dir, open)
}

// lastKeyWritten is when a key was last written in dir, the zero time if there is none.
func lastKeyWritten(dir string) (last time.Time) {
	keys, _ := filepath.Glob(filepath.Join(dir, "*.key"))
	for _, key := range keys {
		if fi, err := os.Stat(key); err == nil && fi.ModTime().After(last) {
			last = fi.ModTime()
		}
	}
	return last
}

func openTPMStore(dir string, open openTPM) (*TPMKeyStore, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("creating keystore directory: %w", err)
	}
	t, err := open()
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrTPMUnavailable, err)
	}
	defer t.Close()

	path := filepath.Join(dir, sealedSecretFileName)
	blob, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		blob, err = sealStoreSecret(t, dir, path)
	}
	if err != nil {
		return nil, err
	}
	secret, err := unsealSecret(t, blob)
	if err != nil {
		return nil, fmt.Errorf("%w: this TPM does not open the key store: %w", ErrTPMUnavailable, err)
	}
	// Either this run sealed it or an earlier one stopped between the two steps: the plain
	// copy goes only now that the TPM has given back the same bytes.
	plain := filepath.Join(dir, secretFileName)
	if old, err := readSecretFile(plain); err == nil {
		if subtle.ConstantTimeCompare(old, secret) != 1 {
			return nil, errors.New("the key store has a plain secret and a sealed one, and they differ")
		}
		if err := os.Remove(plain); err != nil {
			return nil, fmt.Errorf("removing the plain keystore secret: %w", err)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	fs, err := openFileKeyStore(dir, secret, true)
	if err != nil {
		return nil, err
	}
	return &TPMKeyStore{fs}, nil
}

// sealStoreSecret seals the secret the store already uses, or a new one, and writes the
// result to path. It returns what path holds: another process may have been first.
func sealStoreSecret(t transport.TPM, dir, path string) ([]byte, error) {
	secret, err := credentialSecret()
	if err != nil {
		return nil, err
	}
	if secret == nil {
		secret, err = readSecretFile(filepath.Join(dir, secretFileName))
		if errors.Is(err, os.ErrNotExist) {
			secret, err = newSecret()
		}
		if err != nil {
			return nil, err
		}
	}
	blob, err := sealSecret(t, secret)
	if err != nil {
		return nil, fmt.Errorf("%w: sealing the key store: %w", ErrTPMUnavailable, err)
	}
	if _, err := createOnce(path, blob); err != nil {
		return nil, fmt.Errorf("creating %s: %w", sealedSecretFileName, err)
	}
	return os.ReadFile(path)
}

// sealedSecret is the file format: the two halves of the TPM object, as the TPM gives them.
type sealedSecret struct {
	Version int    `json:"version"`
	Public  []byte `json:"public"`
	Private []byte `json:"private"`
}

// storageRoot makes the TPM's standard ECC storage key. It is derived from the chip's own
// seed, so it is the same key every time on one machine and on no other.
func storageRoot(t transport.TPM) (*tpm2.CreatePrimaryResponse, error) {
	return tpm2.CreatePrimary{
		PrimaryHandle: tpm2.TPMRHOwner,
		InPublic:      tpm2.New2B(tpm2.ECCSRKTemplate),
	}.Execute(t)
}

// encryptedSession hides the secret on the wires between the processor and the chip.
func encryptedSession(root *tpm2.CreatePrimaryResponse, direction tpm2.AuthOption) (tpm2.Session, error) {
	public, err := root.OutPublic.Contents()
	if err != nil {
		return nil, err
	}
	return tpm2.HMAC(tpm2.TPMAlgSHA256, 16, tpm2.Salted(root.ObjectHandle, *public), direction), nil
}

func sealSecret(t transport.TPM, secret []byte) ([]byte, error) {
	root, err := storageRoot(t)
	if err != nil {
		return nil, err
	}
	defer tpm2.FlushContext{FlushHandle: root.ObjectHandle}.Execute(t) //nolint:errcheck
	session, err := encryptedSession(root, tpm2.AESEncryption(128, tpm2.EncryptIn))
	if err != nil {
		return nil, err
	}
	sealed, err := tpm2.Create{
		ParentHandle: tpm2.AuthHandle{Handle: root.ObjectHandle, Name: root.Name, Auth: session},
		InSensitive: tpm2.TPM2BSensitiveCreate{Sensitive: &tpm2.TPMSSensitiveCreate{
			Data: tpm2.NewTPMUSensitiveCreate(&tpm2.TPM2BSensitiveData{Buffer: secret}),
		}},
		InPublic: tpm2.New2B(tpm2.TPMTPublic{
			Type:             tpm2.TPMAlgKeyedHash,
			NameAlg:          tpm2.TPMAlgSHA256,
			ObjectAttributes: tpm2.TPMAObject{FixedTPM: true, FixedParent: true, UserWithAuth: true, NoDA: true},
		}),
	}.Execute(t)
	if err != nil {
		return nil, err
	}
	return json.Marshal(sealedSecret{Version: 1, Public: tpm2.Marshal(sealed.OutPublic), Private: tpm2.Marshal(sealed.OutPrivate)})
}

func unsealSecret(t transport.TPM, blob []byte) ([]byte, error) {
	var stored sealedSecret
	if err := json.Unmarshal(blob, &stored); err != nil || stored.Version != 1 {
		return nil, fmt.Errorf("%s is damaged or of a later version", sealedSecretFileName)
	}
	public, err := tpm2.Unmarshal[tpm2.TPM2BPublic](stored.Public)
	if err != nil {
		return nil, err
	}
	private, err := tpm2.Unmarshal[tpm2.TPM2BPrivate](stored.Private)
	if err != nil {
		return nil, err
	}
	root, err := storageRoot(t)
	if err != nil {
		return nil, err
	}
	defer tpm2.FlushContext{FlushHandle: root.ObjectHandle}.Execute(t) //nolint:errcheck
	loaded, err := tpm2.Load{
		ParentHandle: tpm2.AuthHandle{Handle: root.ObjectHandle, Name: root.Name, Auth: tpm2.PasswordAuth(nil)},
		InPrivate:    *private,
		InPublic:     *public,
	}.Execute(t)
	if err != nil {
		return nil, err
	}
	defer tpm2.FlushContext{FlushHandle: loaded.ObjectHandle}.Execute(t) //nolint:errcheck
	session, err := encryptedSession(root, tpm2.AESEncryption(128, tpm2.EncryptOut))
	if err != nil {
		return nil, err
	}
	out, err := tpm2.Unseal{ItemHandle: tpm2.AuthHandle{Handle: loaded.ObjectHandle, Name: loaded.Name, Auth: session}}.Execute(t)
	if err != nil {
		return nil, err
	}
	if len(out.OutData.Buffer) < secretLen {
		return nil, errors.New("the sealed secret is too short")
	}
	return out.OutData.Buffer, nil
}
