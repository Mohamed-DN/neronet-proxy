package door

import (
	"context"
	"crypto/ecdsa"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func put(t *testing.T, path string, b []byte) {
	t.Helper()
	if err := os.WriteFile(path, b, 0o600); err != nil {
		t.Fatal(err)
	}
}

func putCertificate(t *testing.T, f *Files) *tls.Certificate {
	t.Helper()
	c := certificate(t, "*.home.example.org")
	key, err := x509.MarshalECPrivateKey(c.PrivateKey.(*ecdsa.PrivateKey))
	if err != nil {
		t.Fatal(err)
	}
	put(t, f.Certificate, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: c.Certificate[0]}))
	put(t, f.Key, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: key}))
	return c
}

func TestTheDoorFollowsItsFiles(t *testing.T) {
	dir := t.TempDir()
	f := &Files{Certificate: filepath.Join(dir, "crt"), Key: filepath.Join(dir, "key"), Services: filepath.Join(dir, "services"), Logf: t.Logf}
	d := New(Config{Certificate: f.Get, Logf: t.Logf})
	if _, err := f.Get(); err == nil || f.Load(d) == nil {
		t.Fatal("a door without files opened")
	}
	putCertificate(t, f)
	page := func(id, name string) string {
		return `{"id":"` + id + `","name":"` + name + `","target":{"scheme":"http","address":"127.0.0.1:80"}}`
	}
	put(t, f.Services, []byte("["+page("a", photos)+"]"))
	if err := f.Load(d); err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithCancel(context.Background())
	ended := make(chan struct{})
	go func() { f.Follow(ctx, d, 5*time.Millisecond); close(ended) }()
	until := func(what string, ok func() bool) {
		t.Helper()
		for range 400 {
			if ok() {
				return
			}
			time.Sleep(5 * time.Millisecond)
		}
		t.Fatal(what)
	}
	pages := func() int { return len(*d.pages.Load()) }

	put(t, f.Services, []byte("["+page("a", photos)+","+page("b", notes)+"]"))
	until("the new service did not come", func() bool { return pages() == 2 })
	renewed := putCertificate(t, f)
	until("the new certificate did not come", func() bool {
		c, _ := f.Get()
		return string(c.Certificate[0]) == string(renewed.Certificate[0])
	})
	// Half a file, and none, change nothing.
	put(t, f.Services, []byte("["+page("a", photos)))
	put(t, f.Key, nil)
	time.Sleep(50 * time.Millisecond)
	if c, err := f.Get(); err != nil || string(c.Certificate[0]) != string(renewed.Certificate[0]) || pages() != 2 {
		t.Error("a broken file took the door down")
	}
	put(t, f.Services, []byte("[]"))
	until("the services did not go", func() bool { return pages() == 0 })
	stop()
	<-ended
}
