package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"golang.org/x/crypto/acme"
	"golang.org/x/crypto/acme/autocert"
)

const publicName = "standby.example.org"

// authority is autocert's place: it gives what it is told to, and counts.
type authority struct {
	sync.Mutex
	give  *tls.Certificate
	asked int
	proof int
}

func (a *authority) GetCertificate(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
	a.Lock()
	defer a.Unlock()
	if len(hello.SupportedProtos) == 1 {
		a.proof++
		return &tls.Certificate{}, nil
	}
	a.asked++
	if a.give == nil {
		return nil, errors.New("too many attempts")
	}
	return a.give, nil
}

func until(t *testing.T, at time.Time) *tls.Certificate {
	t.Helper()
	dir := t.TempDir()
	cfg := settings{CertFile: filepath.Join(dir, "c"), KeyFile: filepath.Join(dir, "k")}
	writeCertificate(t, cfg, 1, at)
	pair := must(tls.LoadX509KeyPair(cfg.CertFile, cfg.KeyFile))
	return &pair
}

func TestStrangersSpendNoAttemptAtTheAuthority(t *testing.T) {
	a := &authority{}
	empty := must(selfMade(publicName))
	i := &issued{name: publicName, manager: a, logf: t.Logf, empty: empty}
	for _, name := range []string{"", "other.example.org"} {
		if _, err := i.get(&tls.ClientHelloInfo{ServerName: name}); err == nil {
			t.Errorf("%q is answered", name)
		}
	}
	for _, name := range []string{publicName, "STANDBY.example.org."} {
		if c, err := i.get(&tls.ClientHelloInfo{ServerName: name, SupportedProtos: []string{"http/1.1", acme.ALPNProto}}); err != nil || c != empty {
			t.Errorf("%s before there is a certificate: %v", name, err)
		}
	}
	if endOf(empty).After(time.Now()) {
		t.Error("the one that stands in its place looks good")
	}
	if _, err := i.get(&tls.ClientHelloInfo{ServerName: "other.example.org", SupportedProtos: []string{acme.ALPNProto}}); err == nil || a.proof != 0 {
		t.Error("the proof for another name was looked for")
	}
	if a.asked != 0 || !i.ends().IsZero() {
		t.Fatalf("%d attempts", a.asked)
	}
	if _, err := i.get(&tls.ClientHelloInfo{ServerName: publicName, SupportedProtos: []string{acme.ALPNProto}}); err != nil || a.proof != 1 {
		t.Fatalf("the authority does not see its proof: %v", err)
	}
	a.give = until(t, time.Now().Add(90*24*time.Hour))
	if err := i.ask(); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{publicName, "STANDBY.example.org."} {
		if c, err := i.get(&tls.ClientHelloInfo{ServerName: name}); err != nil || c != a.give {
			t.Errorf("%s: %v", name, err)
		}
	}
	a.give = nil
	if i.ask() == nil || i.ends().IsZero() {
		t.Error("a failed look took the certificate away")
	}
}

// since gives how often it was asked since the last time, and what it gives from now on.
func (a *authority) since(give *tls.Certificate) int {
	a.Lock()
	defer a.Unlock()
	n := a.asked
	a.asked, a.give = 0, give
	return n
}

// A handful of failed attempts an hour is what an authority allows.
func TestAnAuthorityThatRefusesIsAskedSeldom(t *testing.T) {
	good := until(t, time.Date(2100, 1, 1, 0, 0, 0, 0, time.UTC))
	synctest.Test(t, func(t *testing.T) {
		a := &authority{}
		i := &issued{name: publicName, manager: a, logf: func(string, ...any) {}}
		ctx, stop := context.WithCancel(t.Context())
		go i.keep(ctx)
		time.Sleep(time.Hour)
		synctest.Wait()
		if n := a.since(nil); n < 3 || n > 4 {
			t.Errorf("%d attempts in the first hour", n)
		}
		time.Sleep(7 * 24 * time.Hour)
		synctest.Wait()
		if n := a.since(good); n < 24 || n > 32 {
			t.Errorf("%d attempts in the week after", n)
		}
		time.Sleep(askAgainMost)
		synctest.Wait()
		if i.ends().IsZero() {
			t.Error("it gave up")
		}
		a.since(good)
		time.Sleep(24 * time.Hour)
		synctest.Wait()
		if n := a.since(good); n < 23 || n > 25 {
			t.Errorf("looked for a renewed one %d times in a day", n)
		}
		stop()
		synctest.Wait()
	})
}

func TestTheNameAndTheTermsAreSaid(t *testing.T) {
	files := settings{CertFile: "c", KeyFile: "k"}
	name := settings{TLSName: publicName, AcceptTerms: true}
	if err := errors.Join(files.checkTLS(), name.checkTLS()); err != nil {
		t.Fatal(err)
	}
	for what, c := range map[string]settings{
		"nothing":       {},
		"half":          {CertFile: "c"},
		"both":          {CertFile: "c", KeyFile: "k", TLSName: publicName, AcceptTerms: true},
		"a silent yes":  {TLSName: publicName},
		"an address":    {TLSName: "https://" + publicName, AcceptTerms: true},
		"a port":        {TLSName: publicName + ":443", AcceptTerms: true},
		"a number":      {TLSName: "192.0.2.1", AcceptTerms: true},
		"a wildcard":    {TLSName: "*.example.org", AcceptTerms: true},
		"no dot":        {TLSName: "standby", AcceptTerms: true},
		"large letters": {TLSName: "Standby.example.org", AcceptTerms: true},
	} {
		if c.checkTLS() == nil {
			t.Errorf("%s passed", what)
		}
	}
}

func TestTheAccountAndTheCertificateAreForThisProgramOnly(t *testing.T) {
	dir := t.TempDir()
	c := acmeCache(acmeFolder(dir))
	if _, err := c.Get(t.Context(), "acme_account+key"); !errors.Is(err, autocert.ErrCacheMiss) {
		t.Fatal(err)
	}
	if err := c.Put(t.Context(), "../../acme_account+key", []byte("x")); err != nil {
		t.Fatal(err)
	}
	if raw, err := c.Get(t.Context(), "acme_account+key"); err != nil || string(raw) != "x" {
		t.Fatalf("%q, %v", raw, err)
	}
	if fileMode(t, string(c)) != 0o700 || fileMode(t, c.path("acme_account+key")) != 0o600 {
		t.Error("others can read it")
	}
	if err := errors.Join(c.Delete(t.Context(), "acme_account+key"), c.Delete(t.Context(), "acme_account+key")); err != nil {
		t.Error(err)
	}
}

func TestTheCheckSeesARenewalThatFails(t *testing.T) {
	dir := t.TempDir()
	cfg := settings{StateDir: dir, TLSName: publicName, AcceptTerms: true}
	now := time.Now()
	if _, err := checkCertificate(cfg, now); err == nil || !strings.Contains(err.Error(), "none yet") {
		t.Fatal(err)
	}
	pair := settings{CertFile: filepath.Join(dir, "c"), KeyFile: filepath.Join(dir, "k")}
	writeCertificate(t, pair, 1, now.Add(30*24*time.Hour))
	both := bytes.Join([][]byte{must(os.ReadFile(pair.KeyFile)), must(os.ReadFile(pair.CertFile))}, nil)
	put := func(name string) {
		cfg.TLSName = name
		if err := acmeCache(acmeFolder(dir)).Put(t.Context(), name, both); err != nil {
			t.Fatal(err)
		}
	}
	put("another.example.net")
	if _, err := checkCertificate(cfg, now); err == nil {
		t.Error("a certificate for another name is good")
	}
	put(publicName)
	if fine, err := checkCertificate(cfg, now); err != nil || !strings.Contains(fine, "29 days") {
		t.Errorf("%q, %v", fine, err)
	}
	if _, err := checkCertificate(cfg, now.Add(17*24*time.Hour)); err == nil {
		t.Error("13 days are enough")
	}
}
