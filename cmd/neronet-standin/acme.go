package main

import (
	"cmp"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"fmt"
	"io/fs"
	"math/big"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/acme"
	"golang.org/x/crypto/acme/autocert"

	"github.com/sovereign/proxy/v4/internal/durable"
)

const (
	// certificateLeft is how long a certificate has to go on: less means that its renewal has failed for weeks.
	certificateLeft = 14 * 24 * time.Hour
	// A public authority counts failed attempts, a handful for each hour.
	askAgainAfter = 5 * time.Minute
	askAgainMost  = 6 * time.Hour
)

var namePattern = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$`)

func (c settings) checkTLS() error {
	switch {
	case c.TLSName == "" && (c.CertFile == "" || c.KeyFile == ""):
		return errors.New("no certificate: name its files (-tls-cert, -tls-key), or the public name of this computer (-tls-name)")
	case c.TLSName == "":
		return nil
	case c.CertFile != "" || c.KeyFile != "":
		return errors.New("a certificate comes from files or is asked for with -tls-name, not both")
	case len(c.TLSName) > 253 || !namePattern.MatchString(c.TLSName):
		return errors.New("-tls-name is one name in small letters, without a port and without https://")
	case !c.AcceptTerms:
		return fmt.Errorf("read the terms of the authority at %s, then say yes with -acme-accept-terms", c.directory())
	}
	return nil
}

func (c settings) directory() string {
	if c.ACMEDirectory != "" {
		return c.ACMEDirectory
	}
	return autocert.DefaultACMEDirectory
}

// issued is a certificate for one name that this program asks a public authority for and renews, also while it sleeps: the
// day home is dark is too late. The authority proves the name on the TLS port itself (TLS-ALPN-01); nothing listens on
// port 80.
type issued struct {
	name    string
	manager interface {
		GetCertificate(*tls.ClientHelloInfo) (*tls.Certificate, error)
	}
	logf func(string, ...any)
	// empty stands where there is no certificate yet. Nobody accepts it, but whoever set up the router in front sees that the
	// name leads here, which has to be so before the authority can say yes.
	empty *tls.Certificate

	mu   sync.Mutex
	held *tls.Certificate
}

func newIssued(c settings) (*issued, error) {
	empty, err := selfMade(c.TLSName)
	return &issued{name: c.TLSName, logf: c.Logf, empty: empty, manager: &autocert.Manager{
		Prompt:     func(string) bool { return c.AcceptTerms },
		Cache:      acmeCache(acmeFolder(c.StateDir)),
		HostPolicy: autocert.HostWhitelist(c.TLSName),
		Client: &acme.Client{DirectoryURL: c.directory(), HTTPClient: &http.Client{Timeout: 30 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}},
	}}, err
}

// selfMade is a certificate that only its own name and an hour in the past are true of.
func selfMade(name string) (*tls.Certificate, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	at := time.Now().Add(-time.Hour)
	leaf := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "no certificate yet"}, DNSNames: []string{name}, NotBefore: at, NotAfter: at}
	der, err := x509.CreateCertificate(rand.Reader, leaf, leaf, &key.PublicKey, key)
	return &tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}, err
}

// get never asks for a certificate: a stranger's connection must not spend the attempts that the authority allows.
func (i *issued) get(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
	if hello == nil || strings.TrimSuffix(strings.ToLower(hello.ServerName), ".") != i.name {
		return nil, errors.New("another name")
	}
	if len(hello.SupportedProtos) == 1 && hello.SupportedProtos[0] == acme.ALPNProto {
		return i.manager.GetCertificate(hello)
	}
	i.mu.Lock()
	defer i.mu.Unlock()
	return cmp.Or(i.held, i.empty), nil
}

func (i *issued) ends() time.Time {
	i.mu.Lock()
	defer i.mu.Unlock()
	return endOf(i.held)
}

// ask gets the certificate from the disk or from the authority, or the one that was renewed meanwhile.
func (i *issued) ask() error {
	fresh, err := i.manager.GetCertificate(&tls.ClientHelloInfo{ServerName: i.name, CipherSuites: []uint16{tls.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256}})
	if err != nil {
		return err
	}
	i.mu.Lock()
	defer i.mu.Unlock()
	if until := endOf(fresh); !until.Equal(endOf(i.held)) {
		i.logf("the certificate for %s is good until %s", i.name, until.UTC().Format(time.DateOnly))
	}
	i.held = fresh
	return nil
}

// keep asks until there is a certificate, and looks each hour for a renewed one.
func (i *issued) keep(ctx context.Context) {
	pause := askAgainAfter
	for ctx.Err() == nil {
		wait := time.Hour
		if err := i.ask(); err != nil {
			i.logf("no certificate for %s, asking again in %s: %v", i.name, pause, err)
			wait, pause = pause, min(2*pause, askAgainMost)
		} else {
			pause = askAgainAfter
		}
		select {
		case <-ctx.Done():
		case <-time.After(wait):
		}
	}
}

func endOf(c *tls.Certificate) time.Time {
	if c == nil || len(c.Certificate) == 0 {
		return time.Time{}
	}
	leaf := c.Leaf
	if leaf == nil {
		var err error
		if leaf, err = x509.ParseCertificate(c.Certificate[0]); err != nil {
			return time.Time{}
		}
	}
	return leaf.NotAfter
}

func acmeFolder(dir string) string { return filepath.Join(dir, "acme") }

// acmeCache keeps the account and the certificate, both with their private keys. Unlike autocert.DirCache it survives a power
// cut: an account that is made again and again runs into the authority's limits.
type acmeCache string

func (c acmeCache) path(name string) string {
	return filepath.Join(string(c), filepath.Clean(string(filepath.Separator)+name))
}

func (c acmeCache) Get(_ context.Context, name string) ([]byte, error) {
	raw, err := os.ReadFile(c.path(name))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, autocert.ErrCacheMiss
	}
	return raw, err
}

func (c acmeCache) Put(_ context.Context, name string, data []byte) error {
	if err := os.MkdirAll(string(c), 0o700); err != nil {
		return err
	}
	return durable.Write(c.path(name), data, 0o600)
}

func (c acmeCache) Delete(_ context.Context, name string) error {
	if err := os.Remove(c.path(name)); !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}
