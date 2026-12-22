package keystore

import (
	"fmt"
	"runtime"
)

// NewDefaultKeyStore opens the key store a device uses unless it asks for another: DPAPI on
// Windows, an AES-256-GCM encrypted file store with 0600 permissions elsewhere.
//
// On Linux the TPM is used when the store was sealed to it earlier, never by itself: a store
// sealed to a chip is lost when the chip is cleared, which is the operator's choice to make
// (NewKeyStoreByBackend with "linux_tpm2"). macOS has no hardware-backed store here:
// EnclaveKeyStore is a file store under another name, so a Mac reports the file store it uses.
func NewDefaultKeyStore(dir string) (KeyStore, error) {
	switch runtime.GOOS {
	case "windows":
		ks, err := NewDPAPIKeyStore(dir)
		if err == nil {
			return ks, nil
		}
	case "linux":
		return newDefaultLinuxStore(dir)
	}
	return NewFileKeyStore(dir)
}

// NewKeyStoreByBackend creates a keystore with the explicitly requested backend type.
func NewKeyStoreByBackend(backend string, dir string) (KeyStore, error) {
	switch backend {
	case "windows_dpapi":
		return NewDPAPIKeyStore(dir)
	case "linux_tpm2":
		return NewTPMKeyStore(dir)
	case "apple_secure_enclave":
		return NewEnclaveKeyStore(dir)
	case "secure_file_0600", "file":
		return NewFileKeyStore(dir)
	default:
		return nil, fmt.Errorf("unknown keystore backend: %s", backend)
	}
}
