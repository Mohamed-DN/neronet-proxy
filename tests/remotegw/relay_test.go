//go:build rgwit

package remotegw

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"tailscale.com/types/key"

	"github.com/sovereign/proxy/v4/internal/derpwire"
	"github.com/sovereign/proxy/v4/pkg/control"
)

// Slice 2 of ADR 0043: the DERP relay shares TCP 443 under its own name. The real
// sovereign-derp-relay binary listens on loopback with a certificate for relay.example.test (a
// self-signed one here; on a host it comes from certbot, HTTP-01 or DNS-01), fetches its admission
// snapshot from a stub control plane over TLS, and a real relay client (internal/derpwire, the code
// the nodes run) connects to it through the router.

const relayName = "relay.example.test"

type relayRig struct {
	t       *testing.T
	roots   *x509.CertPool
	url     string
	certFP  string
	admit   []key.NodePrivate
	keysHex []string
}

func relayCert(t *testing.T) (tls.Certificate, []byte) {
	t.Helper()
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: relayName},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour),
		DNSNames: []string{relayName, "localhost"}, KeyUsage: x509.KeyUsageDigitalSignature,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &k.PublicKey, k)
	if err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: k}, der
}

// startRelayRig runs the real relay binary on 127.0.0.1:8447 and maps relayName to the host's
// outside address. It admits the two returned node keys.
func startRelayRig(t *testing.T, dir, public string) (*relayRig, key.NodePrivate, key.NodePrivate) {
	t.Helper()
	hosts, err := os.ReadFile("/etc/hosts")
	if err != nil {
		t.Skipf("cannot read /etc/hosts: %v", err)
	}
	f, err := os.OpenFile("/etc/hosts", os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Skipf("cannot edit /etc/hosts: %v", err)
	}
	_, werr := f.WriteString("\n" + public + " " + relayName + "\n")
	_ = f.Close()
	if werr != nil {
		t.Skipf("cannot edit /etc/hosts: %v", werr)
	}
	t.Cleanup(func() { _ = os.WriteFile("/etc/hosts", hosts, 0o644) })

	a, b := key.NewNode(), key.NewNode()
	toHex := func(k key.NodePrivate) string { r := k.Public().Raw32(); return hex.EncodeToString(r[:]) }

	cred := "nrr1_" + strings.Repeat("0123456789abcdef", 4)
	admission := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v4/control/relay/admission" || r.Header.Get("Authorization") != "Bearer "+cred {
			http.Error(w, "no", http.StatusUnauthorized)
			return
		}
		_ = json.NewEncoder(w).Encode(control.RelayAdmissionSnapshot{
			Keys: []string{toHex(a), toHex(b)}, GeneratedAtUnix: time.Now().Unix(), MaxStalenessSeconds: 3600,
		})
	}))
	admission.StartTLS()
	t.Cleanup(admission.Close)

	cert, der := relayCert(t)
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyDER, err := x509.MarshalECPrivateKey(cert.PrivateKey.(*ecdsa.PrivateKey))
	if err != nil {
		t.Fatal(err)
	}
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})
	caPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: admission.Certificate().Raw})
	write := func(name string, data []byte) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, data, 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}

	bin := filepath.Join(dir, "sovereign-derp-relay")
	if p := os.Getenv("RELAY_BIN"); p != "" {
		bin = p // an already built relay (the arm64 package binary under emulation)
	} else {
		build := exec.Command("go", "build", "-o", bin, "./cmd/sovereign-derp-relay")
		build.Dir = filepath.Join("..", "..")
		if out, err := build.CombinedOutput(); err != nil {
			t.Fatalf("go build relay: %v\n%s", err, out)
		}
	}
	logf, _ := os.Create(filepath.Join(dir, "relay.log"))
	cmd := exec.Command(bin)
	cmd.Dir = dir
	cmd.Env = []string{
		"PATH=" + os.Getenv("PATH"),
		"SOVEREIGN_RELAY_LISTEN_ADDR=127.0.0.1:8447",
		"SOVEREIGN_RELAY_TLS_CERT=" + write("relay.crt", certPEM),
		"SOVEREIGN_RELAY_TLS_KEY=" + write("relay.key", keyPEM),
		"SOVEREIGN_RELAY_IDENTITY_FILE=" + filepath.Join(dir, "relay-identity.key"),
		"SOVEREIGN_RELAY_ADMISSION_URL=" + admission.URL + "/v4/control/relay/admission",
		"SOVEREIGN_RELAY_CREDENTIAL_FILE=" + write("relay.cred", []byte(cred+"\n")),
		"SOVEREIGN_RELAY_CA_FILE=" + write("admission-ca.pem", caPEM),
	}
	cmd.Stdout, cmd.Stderr = logf, logf
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	p := &proc{cmd: cmd}
	t.Cleanup(p.stop)
	waitFor(t, "the relay to listen", 15*time.Second, func() bool {
		_, err := tlsFingerprint("127.0.0.1:8447", relayName)
		return err == nil
	})

	roots := x509.NewCertPool()
	roots.AppendCertsFromPEM(certPEM)
	return &relayRig{t: t, roots: roots, url: "https://" + relayName + ":443/derp", certFP: fingerprint(der)}, a, b
}

// pool is a relay client with the code the nodes run: it verifies the relay's certificate against
// the CA it was given and presents its own key.
func (r *relayRig) pool(k key.NodePrivate, received chan<- string) *derpwire.Pool {
	r.t.Helper()
	p, err := derpwire.NewPool(k.Raw32(), &tls.Config{RootCAs: r.roots}, func(_ string, _ [32]byte, packet []byte) {
		if received != nil {
			received <- string(packet)
		}
	}, r.t.Logf)
	if err != nil {
		r.t.Fatal(err)
	}
	r.t.Cleanup(func() { _ = p.Close() })
	if err := p.Configure([]derpwire.Relay{{ID: "gw-relay", URL: r.url}}); err != nil {
		r.t.Fatal(err)
	}
	return p
}
