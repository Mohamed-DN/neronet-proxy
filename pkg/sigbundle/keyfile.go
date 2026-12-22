package sigbundle

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/json"
	"errors"

	"golang.org/x/crypto/scrypt"
)

// MinPassphrase is the shortest passphrase a key file is written with.
const MinPassphrase = 12

const (
	keyFileFormat = "neronet-signing-key-v1"
	scryptN       = 1 << 17
)

// keyFile is a private key as it is stored: the seeds, encrypted with a key derived from a
// passphrase. The public half stays readable, so that the file can be recognised.
type keyFile struct {
	Format string `json:"format"`
	Signer Signer `json:"signer"`
	Salt   []byte `json:"salt"`
	Nonce  []byte `json:"nonce"`
	Seeds  []byte `json:"encrypted_seeds"`
}

func passphraseCipher(passphrase, salt []byte) (cipher.AEAD, error) {
	key, err := scrypt.Key(passphrase, salt, scryptN, 8, 1, 32)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

// Encrypt is the content of a key file for this key.
func (k *PrivateKey) Encrypt(name string, passphrase []byte) ([]byte, error) {
	if len(passphrase) < MinPassphrase {
		return nil, errors.New("the passphrase is too short: at least 12 characters")
	}
	f := keyFile{Format: keyFileFormat, Signer: k.Signer(name), Salt: make([]byte, 32), Nonce: make([]byte, 12)}
	if _, err := rand.Read(f.Salt); err != nil {
		return nil, err
	}
	if _, err := rand.Read(f.Nonce); err != nil {
		return nil, err
	}
	aead, err := passphraseCipher(passphrase, f.Salt)
	if err != nil {
		return nil, err
	}
	f.Seeds = aead.Seal(nil, f.Nonce, k.seeds(), []byte(keyFileFormat))
	return json.MarshalIndent(f, "", "  ")
}

// Decrypt opens a key file. The signer returned is computed from the private key, not read
// from the readable part of the file, which anyone could have changed.
func Decrypt(data, passphrase []byte) (*PrivateKey, Signer, error) {
	var f keyFile
	if err := json.Unmarshal(data, &f); err != nil || f.Format != keyFileFormat || len(f.Nonce) != 12 {
		return nil, Signer{}, errors.New("not a NeroNet signing key file")
	}
	aead, err := passphraseCipher(passphrase, f.Salt)
	if err != nil {
		return nil, Signer{}, err
	}
	seeds, err := aead.Open(nil, f.Nonce, f.Seeds, []byte(keyFileFormat))
	if err != nil {
		return nil, Signer{}, errors.New("wrong passphrase, or the key file is damaged")
	}
	k, err := keyFromSeeds(seeds)
	if err != nil {
		return nil, Signer{}, err
	}
	return k, k.Signer(f.Signer.Name), nil
}
