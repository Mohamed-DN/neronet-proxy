package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"github.com/sovereign/proxy/v4/internal/durable"
)

// A second start sends its owner to the page of the first, and there the passphrase is typed. Every user of the computer can
// listen on that port, so the first proves that it is the owner's: it knows a secret that lies in the folder of the key,
// which only the owner can read.

func proofPath(dir string) string { return filepath.Join(dir, "page.secret") }

// newProof makes the secret of this run. Without a folder that is the owner's alone there is none, and a second start says
// that the port is taken.
func newProof(dir string) ([]byte, error) {
	if err := ownersOnly(dir); err != nil {
		return nil, err
	}
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		return nil, err
	}
	return secret, durable.Write(proofPath(dir), secret, 0o600)
}

func proof(secret []byte, host, question string) []byte {
	mac := hmac.New(sha256.New, secret)
	_, _ = mac.Write([]byte("neronet-sign page\n" + host + "\n" + question))
	return mac.Sum(nil)
}

// isOurs is whether the program at this address is the owner's own neronet-sign.
func isOurs(dir, host string) bool {
	secret, err := os.ReadFile(proofPath(dir))
	if err != nil || len(secret) != 32 {
		return false
	}
	random := make([]byte, 32)
	if _, err := rand.Read(random); err != nil {
		return false
	}
	question := hex.EncodeToString(random)
	r, err := http.NewRequest(http.MethodGet, "http://"+host+"/api/proof?question="+question, nil)
	if err != nil {
		return false
	}
	r.Header.Set("X-NeroNet-Sign", "1")
	// Not through a proxy, and not to another address that the answer names.
	direct := &http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{DisableKeepAlives: true},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	answer, err := direct.Do(r)
	if err != nil {
		return false
	}
	defer func() { _ = answer.Body.Close() }()
	var said string
	if json.NewDecoder(http.MaxBytesReader(nil, answer.Body, 4096)).Decode(&said) != nil {
		return false
	}
	got, err := hex.DecodeString(said)
	return err == nil && hmac.Equal(got, proof(secret, host, question))
}
