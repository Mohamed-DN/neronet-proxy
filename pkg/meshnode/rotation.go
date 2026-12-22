package meshnode

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/crypto"
)

// Replacing this node's key (ADR 0046).
//
// The new key is on disk before the control plane hears of it, and the old one stays until the control plane has
// confirmed. Between the two the node may stop, or the answer may be lost; which key is in force is then settled
// by registering: the control plane answers ErrKeyRotated to the old key once the new one has replaced it. A new
// key that is already on disk is always used again and never overwritten, because it may be the one in force.

// nextIdentitySuffix names the key that is about to replace the identity, next to it.
const nextIdentitySuffix = ".next"

// errIdentityReplaced ends a node whose key on disk has just changed: it must start again with the new one.
var errIdentityReplaced = errors.New("this node's key was replaced")

// identityRotator replaces the identity file at path. A nil rotator does nothing: a node whose key was handed to it
// (the app's, from the system's key store) does not own a file to replace.
type identityRotator struct {
	path string
	// replaced is told once the new key is in place.
	replaced func()
}

// withRotation announces that the node replaces its key when asked.
func withRotation(c control.CapabilityDesc, r *identityRotator) control.CapabilityDesc {
	if r == nil {
		return c
	}
	c.Capabilities = append(append([]string(nil), c.Capabilities...), control.RotationCapability)
	return c
}

// rotate asks the control plane to accept a new key for this node and puts it in place.
func (r *identityRotator) rotate(ctx context.Context, client *control.Client, nodeID string, current *crypto.Keypair) error {
	if r == nil {
		return errors.New("this node cannot replace its key")
	}
	next, err := loadOrCreateIdentity(r.path + nextIdentitySuffix)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := client.RotateKey(ctx, nodeID, current, next); err != nil {
		return err
	}
	return r.promote()
}

// promote puts the new key in place of the old one. There must be one on disk.
func (r *identityRotator) promote() error {
	next := r.path + nextIdentitySuffix
	key, err := readIdentity(next)
	if err != nil {
		return fmt.Errorf("no usable new key at %s: %w", next, err)
	}
	if renameErr := os.Rename(next, r.path); renameErr != nil {
		// A key file mounted by itself into a container can be written but not replaced. The copy at next is
		// left where it is until the new one is known to be whole.
		if err := os.WriteFile(r.path, key.PrivateKey[:], 0o600); err != nil {
			return errors.Join(renameErr, err)
		}
		if stored, err := readIdentity(r.path); err != nil || stored.PrivateKey != key.PrivateKey {
			return errors.Join(renameErr, errors.New("the new key was not stored whole"), err)
		}
		_ = os.Remove(next)
	}
	syncDir(filepath.Dir(r.path))
	log.Printf("[SOVEREIGN-NODE] This node's key was replaced; starting again with the new one")
	r.replaced()
	return nil
}

// recover handles a registration refused because the key was replaced: the answer to an earlier rotation was lost,
// and the key in force is the one waiting on disk. It reports whether the new key is now in place.
func (r *identityRotator) recover(err error) bool {
	if !errors.Is(err, control.ErrKeyRotated) {
		return false
	}
	if r != nil {
		promoteErr := r.promote()
		if promoteErr == nil {
			return true
		}
		err = promoteErr
	}
	log.Printf("[SOVEREIGN-NODE] ERROR: the control plane replaced this node's key and this machine does not have the new one (%v). This is an old copy of the identity: enrol the machine again as a new device", err)
	return false
}

// syncDir makes a rename in dir survive a power cut, where the system allows it.
func syncDir(dir string) {
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		_ = d.Close()
	}
}
