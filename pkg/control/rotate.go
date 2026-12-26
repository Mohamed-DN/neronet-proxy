package control

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"

	"github.com/sovereign/proxy/v4/pkg/crypto"
)

// RotationCapability is announced by a node that replaces its key when the control plane asks (ADR 0046).
const RotationCapability = "key-rotation-v1"

// ErrKeyRotated is a registration refused because this very key was replaced by a newer one. The control plane says
// so only to a caller that has just proved it holds the old key.
var ErrKeyRotated = errors.New("this node's key was replaced by a newer one")

// keyRotatedError keeps the refusal's text, which callers read for its status, and is ErrKeyRotated.
type keyRotatedError struct{ error }

func (e *keyRotatedError) Is(target error) bool { return target == ErrKeyRotated }

// RotateKey replaces the key of this enrolled node with next. It is authenticated by the node's credential and proves
// possession of both keys. When it returns nil the control plane knows only the new key. After any error the
// caller cannot tell which key is in force, so it must keep both until a registration says.
func (c *Client) RotateKey(ctx context.Context, nodeID string, current, next *crypto.Keypair) error {
	ch, err := c.GetChallenge(ctx)
	if err != nil {
		return fmt.Errorf("failed fetching challenge: %w", err)
	}
	oldHex, newHex := hex.EncodeToString(current.PublicKey[:]), hex.EncodeToString(next.PublicKey[:])
	oldProof, err := proofFromChallenge(ch, current.PrivateKey, current.PublicKey, "rotate:"+newHex)
	if err != nil {
		return err
	}
	newProof, err := proofFromChallenge(ch, next.PrivateKey, next.PublicKey, "rotate:"+oldHex)
	if err != nil {
		return err
	}
	req, err := c.newRequest(ctx, "/v4/control/rotate-key", RotateKeyRequest{
		NodeID: nodeID, NewPublicKeyHex: newHex, Nonce: ch.Nonce, OldProof: oldProof, NewProof: newProof,
	})
	if err != nil {
		return err
	}
	resp, err := c.do(c.httpClient, req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return errorFromResponse("key rotation refused", resp)
	}
	var out RotateKeyResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxAnswerBytes)).Decode(&out); err != nil {
		return err
	}
	if !out.Rotated {
		return errors.New("the control plane did not confirm the new key")
	}
	return nil
}
