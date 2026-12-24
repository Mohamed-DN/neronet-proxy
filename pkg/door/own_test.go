package door

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const wildcard = "*.home.example.org"

// signer makes what an authority would, for the public key of a request.
func signer(t *testing.T) func(key []byte, until time.Time, names ...string) string {
	t.Helper()
	sign, _ := authority(t)
	return sign
}

// authority is the same, with the certificate of the authority itself.
func authority(t *testing.T) (func(key []byte, until time.Time, names ...string) string, string) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	ca := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "test"}, IsCA: true, BasicConstraintsValid: true}
	own, err := x509.CreateCertificate(rand.Reader, &x509.Certificate{SerialNumber: ca.SerialNumber, Subject: ca.Subject, IsCA: true,
		BasicConstraintsValid: true, NotAfter: time.Now().Add(time.Hour)}, ca, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	serial := int64(1)
	return func(public []byte, until time.Time, names ...string) string {
		t.Helper()
		from := time.Now().Add(-time.Hour)
		if len(names) > 0 && strings.HasPrefix(names[0], "@") {
			ago, _ := time.ParseDuration(names[0][1:])
			from, names = time.Now().Add(-ago), names[1:]
		}
		subject, err := x509.ParsePKIXPublicKey(public)
		if err != nil {
			t.Fatal(err)
		}
		serial++
		der, err := x509.CreateCertificate(rand.Reader, &x509.Certificate{SerialNumber: big.NewInt(serial), DNSNames: names,
			NotBefore: from, NotAfter: until}, ca, subject, key)
		if err != nil {
			t.Fatal(err)
		}
		return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))
	}, string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: own}))
}

func TestADoorGetsACertificateForAKeyOfItsOwn(t *testing.T) {
	dir, offers := t.TempDir(), filepath.Join(t.TempDir(), OffersFile)
	sign, month := signer(t), time.Now().Add(30*24*time.Hour)
	offer := func(o Offer) {
		t.Helper()
		raw, _ := json.Marshal(o)
		if err := os.WriteFile(offers, raw, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	list := filepath.Join(t.TempDir(), "pages.json")
	if err := os.WriteFile(list, []byte("[]"), 0o600); err != nil {
		t.Fatal(err)
	}
	open := func() *Files {
		t.Helper()
		f := &Files{Own: dir, Offers: offers, Services: list, Logf: t.Logf}
		if err := f.Load(New(Config{Certificate: f.Get, Logf: t.Logf})); err != nil {
			t.Fatal(err)
		}
		return f
	}

	f := open()
	if _, err := f.Get(); err == nil || f.Request() != nil {
		t.Fatal("a door nobody gets a certificate for has one, or asks for it")
	}
	offer(Offer{Name: wildcard})
	if _, err := f.loadCertificate(); err != nil {
		t.Fatal(err)
	}
	first := f.Request()
	if first == nil || first.Name != wildcard || first.InUse != "" {
		t.Fatalf("%+v", first)
	}
	if _, _ = f.loadCertificate(); !bytes.Equal(f.Request().Signature, first.Signature) {
		t.Error("the same request is signed again each time")
	}
	if again := open(); !bytes.Equal(again.Request().PublicKey, first.PublicKey) {
		t.Error("a door that starts again forgot its key")
	}

	stranger, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	other, _ := x509.MarshalPKIXPublicKey(&stranger.PublicKey)
	for what, chain := range map[string]string{
		"for the key of somebody else": sign(other, month, wildcard),
		"for another name":             sign(first.PublicKey, month, "*.example.org"),
		"for one name more":            sign(first.PublicKey, month, wildcard, "home.example.org"),
		"that is over":                 sign(first.PublicKey, time.Now().Add(-time.Minute), wildcard),
		"that begins tomorrow":         sign(first.PublicKey, month, "@-24h", wildcard),
		"that is too long":             sign(first.PublicKey, month, wildcard) + strings.Repeat(" ", 1<<16),
		"that is none":                 "nothing",
	} {
		offer(Offer{Name: wildcard, Chain: chain})
		if fresh, err := f.loadCertificate(); fresh || err == nil {
			t.Errorf("a certificate %s was taken", what)
		}
		if f.Request() == nil {
			t.Errorf("after a certificate %s the door asks for none", what)
		}
	}

	offer(Offer{Name: wildcard, Chain: sign(first.PublicKey, month, wildcard)})
	if fresh, err := f.loadCertificate(); !fresh || err != nil {
		t.Fatal(fresh, err)
	}
	now, err := f.Get()
	if err != nil || now.Leaf.VerifyHostname("photos.home.example.org") != nil {
		t.Fatal(err)
	}
	second := f.Request()
	if bytes.Equal(second.PublicKey, first.PublicKey) || !IsKey(second.InUse) {
		t.Errorf("the next certificate would be for the same key, or the door does not say what it uses: %+v", second)
	}
	if fresh, err := f.loadCertificate(); fresh || err != nil {
		t.Errorf("the certificate in use was taken once more: %v", err)
	}
	if kept, err := open().Get(); err != nil || !bytes.Equal(kept.Leaf.Raw, now.Leaf.Raw) {
		t.Errorf("a door that starts again lost its certificate: %v", err)
	}
	offer(Offer{Name: wildcard, Chain: sign(first.PublicKey, month.Add(time.Hour), "@2h", wildcard)})
	if fresh, err := f.loadCertificate(); fresh || err == nil {
		t.Error("an older certificate took the place of a newer one")
	}
	offer(Offer{Name: wildcard, Chain: sign(second.PublicKey, month.Add(-time.Hour), "@30m", wildcard)})
	if fresh, err := f.loadCertificate(); !fresh || err != nil {
		t.Errorf("a renewal was not taken: %v", err)
	}
	offer(Offer{})
	if _, err := f.loadCertificate(); err != nil || f.Request() != nil {
		t.Errorf("a door for which nobody gets certificates any more goes on asking: %v", err)
	}
	if _, err := f.Get(); err != nil {
		t.Error("and lost the one it has")
	}
	for _, wrong := range []string{"home.example.org", "*.", "*.*.org", "*", "*.home.example.org,x"} {
		offer(Offer{Name: wrong})
		if _, err := f.loadCertificate(); err == nil || f.Request() != nil {
			t.Errorf("the door asks for a certificate for %q", wrong)
		}
	}

	files, _ := os.ReadDir(dir)
	if len(files) != 2 {
		t.Errorf("left in the directory: %v", files)
	}
	for _, e := range files {
		if is, _ := e.Info(); is.Mode().Perm() != 0o600 {
			t.Errorf("%s has mode %v", e.Name(), is.Mode())
		}
	}
}

// A key that could not be kept would be another one after a start, and the certificate for it lost.
func TestADoorAsksForNothingWithAKeyItCouldNotKeep(t *testing.T) {
	dir, offers := filepath.Join(t.TempDir(), "own"), filepath.Join(t.TempDir(), OffersFile)
	if err := os.WriteFile(offers, []byte(`{"name":"`+wildcard+`"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	f := &Files{own: &ownCertificate{dir: dir, offers: offers}, Logf: t.Logf}
	for range 3 {
		if _, err := f.loadCertificate(); err == nil || f.Request() != nil {
			t.Fatalf("%v, %+v", err, f.Request())
		}
	}
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := f.loadCertificate(); err != nil || f.Request() == nil {
		t.Fatalf("with its directory back: %v", err)
	}
}

// The certificate is in use by then: what fails is only the key of the one after it.
func TestADoorTakesACertificateAlsoWhenTheNextKeyFails(t *testing.T) {
	for what, spoil := range map[string]func(string) error{
		"gone":            os.Remove,
		"not replaceable": func(p string) error { return errors.Join(os.Remove(p), os.MkdirAll(filepath.Join(p, "x"), 0o700)) },
	} {
		t.Run(what, func(t *testing.T) {
			dir := t.TempDir()
			offers := filepath.Join(dir, OffersFile)
			offer := func(o Offer) {
				raw, err := json.Marshal(o)
				if err = errors.Join(err, os.WriteFile(offers, raw, 0o600)); err != nil {
					t.Fatal(err)
				}
			}
			f := &Files{own: &ownCertificate{dir: dir, offers: offers}, Logf: t.Logf}
			offer(Offer{Name: wildcard})
			if _, err := f.loadCertificate(); err != nil {
				t.Fatal(err)
			}
			asked := f.Request()
			if err := spoil(filepath.Join(dir, next)); err != nil {
				t.Fatal(err)
			}
			offer(Offer{Name: wildcard, Chain: signer(t)(asked.PublicKey, time.Now().Add(time.Hour), wildcard)})
			_, _ = f.loadCertificate()
			if f.own.now == nil {
				t.Fatal("the certificate was not taken")
			}
			if err := os.RemoveAll(filepath.Join(dir, next)); err != nil {
				t.Fatal(err)
			}
			if _, err := f.loadCertificate(); err != nil || f.Request() == nil || bytes.Equal(f.Request().PublicKey, asked.PublicKey) || f.Request().InUse == "" {
				t.Fatalf("it does not go on with a new key: %v, %+v", err, f.Request())
			}
		})
	}
}

func TestADoorOpensWithADamagedCertificate(t *testing.T) {
	dir, list := t.TempDir(), filepath.Join(t.TempDir(), "pages.json")
	if err := errors.Join(os.WriteFile(list, []byte("[]"), 0o600), os.WriteFile(filepath.Join(dir, inUse), []byte("half"), 0o600),
		os.WriteFile(filepath.Join(dir, OffersFile), []byte(`{"name":"`+wildcard+`"}`), 0o600)); err != nil {
		t.Fatal(err)
	}
	f := &Files{Own: dir, Offers: filepath.Join(dir, OffersFile), Services: list, Logf: t.Logf}
	if err := f.Load(New(Config{Certificate: f.Get, Logf: t.Logf})); err != nil {
		t.Fatal(err)
	}
	if r := f.Request(); r == nil || r.InUse != "" {
		t.Errorf("it does not ask for another: %+v", r)
	}
}

// A browser refuses a chain with a gap, and the first certificate alone looks whole.
func TestADoorMendsTheChainOfItsCertificate(t *testing.T) {
	dir := t.TempDir()
	offers := filepath.Join(dir, OffersFile)
	sign, second := authority(t)
	_, stranger := authority(t)
	offer := func(chain string) {
		raw, err := json.Marshal(Offer{Name: wildcard, Chain: chain})
		if err = errors.Join(err, os.WriteFile(offers, raw, 0o600)); err != nil {
			t.Fatal(err)
		}
	}
	start := func() *Files {
		f := &Files{own: &ownCertificate{dir: dir, offers: offers}, Logf: t.Logf}
		kept, err := f.own.load()
		if err != nil {
			t.Fatal(err)
		}
		f.own.now = kept
		return f
	}
	offer("")
	f := start()
	if _, err := f.loadCertificate(); err != nil {
		t.Fatal(err)
	}
	key := f.Request().PublicKey
	first := sign(key, time.Now().Add(time.Hour), wildcard)
	damaged := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: []byte("half")}))

	for what, after := range map[string]string{"damaged": damaged, "of somebody else": stranger} {
		offer(first + after)
		if fresh, err := f.loadCertificate(); fresh || err == nil {
			t.Fatalf("a chain with a certificate that is %s was taken", what)
		}
	}
	offer(first + second)
	if fresh, err := f.loadCertificate(); !fresh || err != nil {
		t.Fatal(fresh, err)
	}
	kept, err := os.ReadFile(filepath.Join(dir, inUse))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, inUse), []byte(strings.Replace(string(kept), second, damaged, 1)), 0o600); err != nil {
		t.Fatal(err)
	}
	f = start()
	if fresh, err := f.loadCertificate(); !fresh || err != nil || len(f.own.now.Certificate) != 2 {
		t.Fatalf("the chain was not mended: %v %v", fresh, err)
	}
	if fresh, err := f.loadCertificate(); fresh || err != nil {
		t.Fatalf("and is taken again and again: %v", err)
	}
	offer(first)
	if fresh, err := f.loadCertificate(); fresh || err != nil || len(f.own.now.Certificate) != 2 {
		t.Fatalf("a chain cut short took the place of the whole one: %v %v", fresh, err)
	}
}

// The control plane writes the certification request by itself, from the key and the name alone. Both have to come to the
// same bytes, or the signature is worth nothing: door_certificates.test.js reads the same file.
func TestTheRequestIsTheOneTheControlPlaneWrites(t *testing.T) {
	raw, err := os.ReadFile("testdata/request.json")
	if err != nil {
		t.Fatal(err)
	}
	var want struct {
		Name      string `json:"name"`
		PublicKey string `json:"public_key"`
		Signature string `json:"signature"`
		Signed    string `json:"signed"`
	}
	if err := json.Unmarshal(raw, &want); err != nil {
		t.Fatal(err)
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{DNSNames: []string{want.Name}}, key)
	if err != nil {
		t.Fatal(err)
	}
	made, err := x509.ParseCertificateRequest(der)
	if err != nil {
		t.Fatal(err)
	}
	public, _ := base64.StdEncoding.DecodeString(want.PublicKey)
	signed, _ := base64.StdEncoding.DecodeString(want.Signed)
	if !bytes.Equal(bytes.Replace(made.RawTBSCertificateRequest, made.RawSubjectPublicKeyInfo, public, 1), signed) {
		r, err := newRequest(key, want.Name)
		t.Errorf("the request is another one. Now: %s, %s, %s, %v", b64(r.PublicKey), b64(r.Signature), b64(made.RawTBSCertificateRequest), err)
	}
	if strings.Count(string(made.RawTBSCertificateRequest), want.Name) != 1 {
		t.Error("the name is not in it once")
	}
}

func b64(b []byte) string { return base64.StdEncoding.EncodeToString(b) }
