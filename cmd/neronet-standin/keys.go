package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/sovereign/proxy/v4/internal/durable"
	"github.com/sovereign/proxy/v4/pkg/control"
)

func keyPath(dir string) string { return filepath.Join(dir, "standin.key") }

func loadKey(dir string) (ed25519.PrivateKey, error) {
	path := keyPath(dir)
	raw, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, fmt.Errorf("there is no key in %s: make it with -init", dir)
	}
	if err != nil {
		return nil, err
	}
	seed, err := hex.DecodeString(strings.TrimSpace(string(raw)))
	if err != nil || len(seed) != ed25519.SeedSize || [ed25519.SeedSize]byte(seed) == [ed25519.SeedSize]byte{} {
		return nil, fmt.Errorf("%s does not hold a key: put it back from a backup, or delete it, make a new one with -init and show that one to home", path)
	}
	if info, err := os.Stat(path); err == nil && os.PathSeparator == '/' && info.Mode().Perm()&0o077 != 0 {
		return nil, fmt.Errorf("%s can be read by others: chmod 600", path)
	}
	return ed25519.NewKeyFromSeed(seed), nil
}

// makeKey makes the key of this stand-in, or returns the one that is there.
func makeKey(dir string) (ed25519.PrivateKey, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	if _, err := os.Lstat(keyPath(dir)); !errors.Is(err, fs.ErrNotExist) {
		return loadKey(dir)
	}
	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	if err := durable.Write(keyPath(dir), []byte(hex.EncodeToString(key.Seed())+"\n"), 0o600); err != nil {
		return nil, err
	}
	return loadKey(dir)
}

// shortPrint is what the user compares at home, in the form that the console shows for a device.
func shortPrint(public ed25519.PublicKey) string { return control.KeyFingerprint([32]byte(public)) }

// certificate reads the TLS files again when they were renewed: this program sleeps for months.
type certificate struct {
	certFile, keyFile string
	logf              func(string, ...any)

	mu      sync.Mutex
	held    *tls.Certificate
	print   [32]byte
	checked time.Time
}

func (c *certificate) get(*tls.ClientHelloInfo) (*tls.Certificate, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.held != nil && time.Since(c.checked) < time.Minute {
		return c.held, nil
	}
	c.checked = time.Now()
	fresh, print, err := readPair(c.certFile, c.keyFile)
	switch {
	case err == nil && print != c.print:
		if c.held != nil {
			c.logf("a renewed certificate is in use")
		}
		c.held, c.print = fresh, print
	case err != nil && c.held == nil:
		return nil, err
	case err != nil:
		c.logf("the TLS files cannot be read, the old certificate stays in use: %v", err)
	}
	return c.held, nil
}

func (c *certificate) ends() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return endOf(c.held)
}

func readPair(certFile, keyFile string) (*tls.Certificate, [32]byte, error) {
	cert, err := os.ReadFile(certFile)
	if err != nil {
		return nil, [32]byte{}, err
	}
	key, err := os.ReadFile(keyFile)
	if err != nil {
		return nil, [32]byte{}, err
	}
	pair, err := tls.X509KeyPair(cert, key)
	return &pair, sha256.Sum256(append(cert, key...)), err
}
