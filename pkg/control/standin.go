package control

import (
	"bytes"
	"cmp"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"

	"github.com/sovereign/proxy/v4/pkg/standin"
)

// ErrNotStandingIn is a stand-in that answers and has no grant.
var ErrNotStandingIn = errors.New("the stand-in does not stand in")

const (
	standInCredentialPrefix = "nso1_"
	maxBeatBytes            = 8 << 20
)

// askStandInWith gives AskStandIn a client of its own that accepts the system's CAs beside the installation's own. The stand-in
// is on another computer, with a public certificate, and what it says counts by its signatures (pkg/standin); the control
// plane and the relays stay with the installation's CA.
func (c *Client) askStandInWith(caPEM []byte, system func() (*x509.CertPool, error)) {
	pool, err := system()
	if err != nil || pool == nil {
		pool = x509.NewCertPool()
	}
	pool.AppendCertsFromPEM(caPEM)
	transport := markedTransport(http.DefaultTransport.(*http.Transport).Clone())
	transport.TLSClientConfig = &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}
	c.conns.track(transport)
	client := *c.httpClient // the timeout, and that no redirect is followed
	client.Transport = transport
	c.standInClient = &client
}

// AskStandIn sends a beat to a stand-in and returns its answer, which nobody has verified yet. It shows the credential made
// for that server and nothing that counts at the control plane, and its answers do not count as the control plane's.
func (c *Client) AskStandIn(ctx context.Context, where *StandIn, beat standin.BeatRequest) (*standin.Envelope, error) {
	secret, ours := strings.CutPrefix(where.Credential, standInCredentialPrefix)
	if raw, err := hex.DecodeString(secret); !ours || err != nil || len(raw) != 32 {
		return nil, errors.New("there is no credential for the stand-in")
	}
	if err := CheckURL(where.URL); err != nil && (!c.insecure || !errors.Is(err, ErrInsecureURL)) {
		return nil, fmt.Errorf("the stand-in: %w", err)
	}
	body, err := json.Marshal(beat)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimSuffix(where.URL, "/")+"/v1/beat", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+where.Credential)
	resp, err := cmp.Or(c.standInClient, c.httpClient).Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusOK:
	case http.StatusServiceUnavailable:
		return nil, ErrNotStandingIn
	default:
		return nil, fmt.Errorf("the stand-in answered with status %d", resp.StatusCode)
	}
	var answer standin.Envelope
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxBeatBytes)).Decode(&answer); err != nil {
		return nil, err
	}
	return &answer, nil
}
