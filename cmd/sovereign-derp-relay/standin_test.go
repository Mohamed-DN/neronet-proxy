package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"tailscale.com/types/key"

	"github.com/sovereign/proxy/v4/internal/derpwire"
)

// The real relay with home dark: the stand-in lets a device in, blocks it, and home's no closes everything.
func TestARelayAsksTheStandInWhileHomeIsSilent(t *testing.T) {
	ca := newCA(t)
	cred := credential()
	cp := newControlPlane(t, ca, cred)
	cp.set(nil, 60, true)
	var gone atomic.Bool
	home := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if gone.Load() {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		cp.server.Config.Handler.ServeHTTP(w, r)
	}))
	home.TLS = cp.server.TLS
	home.StartTLS()
	defer home.Close()
	a, b := key.NewNode(), key.NewNode()
	var answer atomic.Pointer[derpwire.StandInKeys]
	end := time.Now().Add(time.Hour).Unix()
	answer.Store(&derpwire.StandInKeys{Keys: []string{pubHex(a), pubHex(b)}, NotAfter: end})
	standIn := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _ = json.NewEncoder(w).Encode(answer.Load()) }))
	defer standIn.Close()

	dir := t.TempDir()
	certPEM, keyPEM := ca.leaf(t)
	cfg := relayConfig{
		ListenAddr: "127.0.0.1:0", STUNAddr: "off",
		CertFile: write(t, dir, "tls.crt", certPEM), KeyFile: write(t, dir, "tls.key", keyPEM),
		IdentityFile: filepath.Join(dir, "identity"), CredentialFile: write(t, dir, "credential", []byte(cred)),
		CAFile: write(t, dir, "ca.crt", ca.pem), AdmissionURL: home.URL + "/v4/control/relay/admission",
		StandInURL: "http://192.0.2.1/v1/relay-keys", Refresh: 100 * time.Millisecond, Logf: t.Logf,
	}
	if err := run(context.Background(), cfg, nil); err == nil {
		t.Fatal("a stand-in on another computer was taken")
	}
	cfg.StandInURL = standIn.URL
	ctx, cancel := context.WithCancel(context.Background())
	addr, done := make(chan net.Addr, 1), make(chan error, 1)
	go func() { done <- run(ctx, cfg, func(a net.Addr) { addr <- a }) }()
	defer func() { cancel(); <-done }()
	url := "https://" + (<-addr).String() + "/derp"
	pa, pb := pool(t, ca, a, url, nil), pool(t, ca, b, url, nil)
	eventually(t, "both admitted", 5*time.Second, func() bool { return len(pa.Homes()) == 1 && len(pb.Homes()) == 1 })

	answer.Store(&derpwire.StandInKeys{Keys: []string{pubHex(b)}, Closed: []string{pubHex(a)}, NotAfter: end})
	eventually(t, "the blocked device out", 5*time.Second, func() bool { return len(pa.Homes()) == 0 })
	eventually(t, "the other one in", 10*time.Second, func() bool { return len(pb.Homes()) == 1 })

	gone.Store(true)
	eventually(t, "everybody out", 5*time.Second, func() bool { return len(pb.Homes()) == 0 })
	never(t, "anybody in", time.Second, func() bool { return len(pa.Homes())+len(pb.Homes()) > 0 })
}
