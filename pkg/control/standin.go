package control

import (
	"bytes"
	"context"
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
	resp, err := c.httpClient.Do(req)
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
