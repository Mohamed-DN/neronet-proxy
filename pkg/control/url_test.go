package control

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/crypto"
)

func TestCheckURLRequiresHTTPSBeyondThisMachine(t *testing.T) {
	for _, ok := range []string{
		"https://console.example.org", "https://10.0.0.5:8443", "HTTPS://console.example.org",
		"http://127.0.0.1:8443", "http://127.8.9.1", "http://localhost:8081", "http://[::1]:8443",
	} {
		if err := CheckURL(ok); err != nil {
			t.Errorf("%s was refused: %v", ok, err)
		}
	}
	for _, bad := range []string{
		"http://console.example.org", "http://10.0.0.5:8081", "http://192.168.1.4", "http://100.64.0.3",
		"http://localhost.example.org", "http://127.0.0.1.example.org", "http://[::ffff:10.0.0.5]:80",
		"http://127.0.0.1@evil.example", "https://user:pass@console.example.org", "ftp://127.0.0.1",
		"console.example.org", "", "https://", "://x",
	} {
		if err := CheckURL(bad); err == nil {
			t.Errorf("%q was accepted", bad)
		}
	}
}

// The refusal must come before anything leaves the machine: the first request of a node
// carries its enrolment secret.
func TestAClientForAPlainRemoteURLSendsNothing(t *testing.T) {
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hits.Add(1) }))
	defer server.Close()

	c := NewClient("http://console.example.org")
	c.httpClient.Transport = roundTripTo(server.Listener.Addr().String())
	c.SetAuthToken("fleet-token")
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_, challengeErr := c.GetChallenge(ctx)
	_, netmapErr := c.Netmap(ctx, "pk_x", 0)
	for _, err := range []error{challengeErr, netmapErr} {
		if err == nil || !strings.Contains(err.Error(), "https") {
			t.Fatalf("the error must say https is required, got %v", err)
		}
	}
	if hits.Load() != 0 {
		t.Fatalf("%d request(s) left the client in clear", hits.Load())
	}

	c.AllowInsecureURL()
	_, _ = c.GetChallenge(ctx)
	if hits.Load() != 1 {
		t.Fatal("the explicit laboratory override did not take effect")
	}
}

// A redirect is not followed: one from https to http would carry the bearer credential
// over in clear, because net/http keeps it for the same host name.
func TestRedirectsAreNotFollowed(t *testing.T) {
	var second atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { second.Add(1) }))
	defer target.Close()
	first := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL+r.URL.Path, http.StatusTemporaryRedirect)
	}))
	defer first.Close()

	c := NewClient(first.URL)
	c.SetAuthToken("fleet-token")
	kp, err := crypto.GenerateKeypair()
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := c.ProveKey(context.Background(), kp.PrivateKey, kp.PublicKey, "x"); err == nil {
		t.Fatal("a redirect was taken for an answer")
	}
	if second.Load() != 0 {
		t.Fatal("the client followed a redirect with its credential")
	}
}

// redirectTo sends every request to one test server, whatever host the URL names.
type redirectTo struct{ addr string }

func roundTripTo(addr string) http.RoundTripper { return redirectTo{addr} }

func (r redirectTo) RoundTrip(req *http.Request) (*http.Response, error) {
	clone := req.Clone(req.Context())
	clone.URL.Host = r.addr
	return http.DefaultTransport.RoundTrip(clone)
}
