package control

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/standin"
)

// A control plane on TLS answering the challenge endpoint, with a self-signed
// certificate of its own. Generated per server: httptest's default certificate is the
// same for every server, which would make two "different" CAs one and the same.
func tlsControlPlane(t *testing.T) (*httptest.Server, []byte) {
	t.Helper()

	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	serial, err := rand.Int(rand.Reader, big.NewInt(1<<62))
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: "test control plane"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses:           []net.IP{net.ParseIP("127.0.0.1")},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}

	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"nonce":"00","cp_public_key":"00"}`))
	}))
	srv.TLS = &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}}
	srv.StartTLS()
	t.Cleanup(srv.Close)

	return srv, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}

func challenge(c *Client) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, err := c.GetChallenge(ctx)
	return err
}

func TestClientWithCATrustsItsControlPlane(t *testing.T) {
	srv, ca := tlsControlPlane(t)

	c, err := NewClientWithCA(srv.URL, ca)
	if err != nil {
		t.Fatalf("NewClientWithCA: %v", err)
	}
	if err := challenge(c); err != nil {
		t.Fatalf("a client given the control plane's CA must reach it: %v", err)
	}
}

func TestDefaultClientRefusesAnUnknownCA(t *testing.T) {
	srv, _ := tlsControlPlane(t)

	if err := challenge(NewClient(srv.URL)); err == nil {
		t.Fatal("a client with only the system roots accepted a certificate no system CA signed")
	}
}

func TestClientWithCARefusesAControlPlaneSignedByAnotherCA(t *testing.T) {
	_, caA := tlsControlPlane(t)
	srvB, _ := tlsControlPlane(t)

	c, err := NewClientWithCA(srvB.URL, caA)
	if err != nil {
		t.Fatalf("NewClientWithCA: %v", err)
	}
	if err := challenge(c); err == nil {
		t.Fatal("a client pinned to one CA accepted a certificate from another")
	}
}

func TestNewClientWithCARefusesBadInput(t *testing.T) {
	srv, ca := tlsControlPlane(t)

	if _, err := NewClientWithCA(srv.URL, []byte("not a certificate")); err == nil {
		t.Error("a CA bundle with no certificate was accepted")
	}
	// A CA means nothing on plain HTTP; accepting it would leave the operator
	// believing the control plane connection is verified.
	if _, err := NewClientWithCA("http://127.0.0.1:8443", ca); err == nil {
		t.Error("a CA was accepted for an http URL")
	}
}

// The node hands this config to its transports (the DERP relay pool). net/http adds
// "h2" to the control client's own TLS config at its first request; a clone taken
// after that offered h2 to every relay, which the relay accepted, and the DERP
// upgrade (HTTP/1.1) then failed on every node.
func TestTransportTLSConfigNeverOffersTheControlClientsALPN(t *testing.T) {
	srv, ca := tlsControlPlane(t)
	c, err := NewClientWithCA(srv.URL, ca)
	if err != nil {
		t.Fatal(err)
	}
	if err := challenge(c); err != nil {
		t.Fatal(err)
	}
	cfg := c.TransportTLSConfig()
	if cfg == nil || cfg.RootCAs == nil {
		t.Fatal("transport TLS config lost the pinned CA")
	}
	if len(cfg.NextProtos) != 0 {
		t.Fatalf("transport TLS config offers %v", cfg.NextProtos)
	}
}

// A recording of the link to the console holds the pre-shared keys, so a node that requires hybrid
// handshakes must not talk to a console that can only do a classical one.
func TestRequireHybridTLSRefusesAClassicalControlPlane(t *testing.T) {
	for name, c := range map[string]struct {
		limit func(*tls.Config)
		want  bool
	}{
		"hybrid":         {func(*tls.Config) {}, true},
		"another hybrid": {func(s *tls.Config) { s.CurvePreferences = []tls.CurveID{tls.SecP256r1MLKEM768} }, true},
		"only curves":    {func(s *tls.Config) { s.CurvePreferences = []tls.CurveID{tls.X25519, tls.CurveP256} }, false},
		"only TLS 1.2":   {func(s *tls.Config) { s.MaxVersion = tls.VersionTLS12 }, false},
	} {
		t.Run(name, func(t *testing.T) {
			srv, ca := tlsControlPlane(t)
			c.limit(srv.TLS)
			plain, err := NewClientWithCA(srv.URL, ca)
			if err != nil {
				t.Fatal(err)
			}
			if err := challenge(plain); err != nil {
				t.Fatalf("a client without the requirement must reach it: %v", err)
			}
			strict, err := NewClientWithCA(srv.URL, ca)
			if err != nil {
				t.Fatal(err)
			}
			if err := strict.RequireHybridTLS(); err != nil {
				t.Fatal(err)
			}
			if err := challenge(strict); (err == nil) != c.want {
				t.Fatalf("reached = %v, want %v (%v)", err == nil, c.want, err)
			}
			relay := strict.TransportTLSConfig()
			conn, err := tls.Dial("tcp", srv.Listener.Addr().String(), relay)
			if (err == nil) != c.want {
				t.Fatalf("a relay was reached = %v, want %v (%v)", err == nil, c.want, err)
			}
			if err == nil {
				_ = conn.Close()
			}
		})
	}
}

// Without a CA of its own the client still trusts the system roots only.
func TestRequireHybridTLSKeepsTheSystemRoots(t *testing.T) {
	srv, _ := tlsControlPlane(t)
	c := NewClient(srv.URL)
	if err := c.RequireHybridTLS(); err != nil {
		t.Fatal(err)
	}
	if err := challenge(c); err == nil {
		t.Fatal("a certificate no system CA signed was accepted")
	}
}

// The stand-in is on another computer with a certificate for the whole world, and what it says counts by its signatures. So
// its client accepts the system's CAs too, and only its client.
func TestOnlyTheStandInMayHaveAPublicCertificate(t *testing.T) {
	home, homeCA := tlsControlPlane(t)
	public, publicCA := tlsControlPlane(t)
	stranger, _ := tlsControlPlane(t)
	system := func() (*x509.CertPool, error) {
		pool := x509.NewCertPool()
		pool.AppendCertsFromPEM(publicCA)
		return pool, nil
	}
	broken := func() (*x509.CertPool, error) { return nil, errors.New("no roots here") }
	client := func(url string, system func() (*x509.CertPool, error)) *Client {
		c, err := newClientWithCA(url, homeCA, system)
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	ask := func(c *Client, url string) error {
		_, err := c.AskStandIn(t.Context(), &StandIn{URL: url, Credential: "nso1_" + strings.Repeat("ab", 32)}, standin.BeatRequest{})
		return err
	}
	var unknown x509.UnknownAuthorityError
	var otherName x509.HostnameError

	c := client(home.URL, system)
	if err := errors.Join(challenge(c), ask(c, public.URL), ask(c, home.URL)); err != nil {
		t.Errorf("the console at home, a stand-in with a public certificate, one with home's: %v", err)
	}
	if err := ask(c, stranger.URL); !errors.As(err, &unknown) {
		t.Errorf("a stand-in with a certificate of nobody: %v", err)
	}
	if err := ask(c, strings.Replace(public.URL, "127.0.0.1", "localhost", 1)); !errors.As(err, &otherName) {
		t.Errorf("a stand-in with another's certificate: %v", err)
	}
	if err := ask(client(home.URL, broken), public.URL); !errors.As(err, &unknown) {
		t.Errorf("without the system's CAs home's is the only one: %v", err)
	}
	if err := ask(client(home.URL, broken), home.URL); err != nil {
		t.Errorf("without the system's CAs home's still counts: %v", err)
	}

	if err := challenge(client(public.URL, system)); !errors.As(err, &unknown) {
		t.Errorf("a console with a public certificate in home's place: %v", err)
	}
	relay, err := tls.Dial("tcp", public.Listener.Addr().String(), c.TransportTLSConfig())
	if err == nil {
		_ = relay.Close()
	}
	if !errors.As(err, &unknown) {
		t.Errorf("a relay with a public certificate: %v", err)
	}
}

// What holds for the control plane's client holds for the stand-in's.
func TestTheStandInsClientIsAsStrict(t *testing.T) {
	_, homeCA := tlsControlPlane(t)
	server, _ := tlsControlPlane(t)
	server.TLS.CurvePreferences = []tls.CurveID{tls.X25519}
	cert, _ := x509.ParseCertificate(server.TLS.Certificates[0].Certificate[0])
	c, err := newClientWithCA("https://home.example", homeCA, func() (*x509.CertPool, error) {
		pool := x509.NewCertPool()
		pool.AddCert(cert)
		return pool, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	where := &StandIn{URL: server.URL, Credential: "nso1_" + strings.Repeat("ab", 32)}
	if _, err := c.AskStandIn(t.Context(), where, standin.BeatRequest{}); err != nil {
		t.Fatal(err)
	}
	if len(c.conns.live) == 0 {
		t.Error("its connections are not left when the network changes")
	}
	c.NetworkChanged()
	if err := c.RequireHybridTLS(); err != nil {
		t.Fatal(err)
	}
	if _, err := c.AskStandIn(t.Context(), where, standin.BeatRequest{}); err == nil {
		t.Error("a classical handshake passed where hybrid ones are required")
	}

	moved := httptest.NewUnstartedServer(http.RedirectHandler("https://127.0.0.1:1/", http.StatusTemporaryRedirect))
	moved.TLS = &tls.Config{Certificates: server.TLS.Certificates}
	moved.StartTLS()
	defer moved.Close()
	where.URL = moved.URL
	if _, err := c.AskStandIn(t.Context(), where, standin.BeatRequest{}); err == nil || !strings.Contains(err.Error(), "307") {
		t.Errorf("a redirect: %v", err)
	}
	if c.standInClient.Timeout != c.httpClient.Timeout {
		t.Error("it has no timeout")
	}
}
