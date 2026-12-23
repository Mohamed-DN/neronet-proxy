package meshnode

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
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

// errIdentityUnusable is an identity file whose contents are no key.
var errIdentityUnusable = errors.New("the stored identity is not a usable key")

// identityRotator replaces the identity file at path. A nil rotator does nothing: a node whose key was handed to it
// (the app's, from the system's key store) does not own a file to replace.
type identityRotator struct {
	path string
	// replaced is told once the new key is in place.
	replaced func()
}

// newIdentityRotator is nil where the key cannot be replaced: there is no file, or the file is mounted by itself (into
// a container), which can be written but not replaced in one step. A power cut in the middle would lose the key.
func newIdentityRotator(path string, replaced func()) *identityRotator {
	if path == "" {
		return nil
	}
	if mounts, err := os.ReadFile("/proc/self/mountinfo"); err == nil && isMountPoint(string(mounts), path) {
		log.Printf("[SOVEREIGN-NODE] %s is mounted by itself, so this node cannot replace its key when asked: mount its directory instead", path)
		return nil
	}
	return &identityRotator{path: path, replaced: replaced}
}

// isMountPoint looks path up in the contents of /proc/self/mountinfo.
func isMountPoint(mountinfo, path string) bool {
	if resolved, err := filepath.EvalSymlinks(path); err == nil {
		path = resolved
	}
	if abs, err := filepath.Abs(path); err == nil {
		path = abs
	}
	// The kernel writes these four as octal, and separates fields with spaces.
	path = strings.NewReplacer(`\`, `\134`, " ", `\040`, "\t", `\011`, "\n", `\012`).Replace(path)
	for line := range strings.Lines(mountinfo) {
		if fields := strings.Fields(line); len(fields) > 4 && fields[4] == path {
			return true
		}
	}
	return false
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
	if _, err := readIdentity(next); err != nil {
		return fmt.Errorf("no usable new key at %s: %w", next, err)
	}
	if err := os.Rename(next, r.path); err != nil {
		return err
	}
	syncDir(filepath.Dir(r.path))
	log.Printf("[SOVEREIGN-NODE] This node's key was replaced; starting again with the new one")
	r.replaced()
	return nil
}

// finishReplacement puts a new key that waits on disk in place of an identity that is gone or damaged: it is the only
// key left, and may be the one in force. An identity that merely cannot be read now is left alone.
func finishReplacement(path string) {
	_, err := readIdentity(path)
	if path == "" || !(errors.Is(err, os.ErrNotExist) || errors.Is(err, errIdentityUnusable)) {
		return
	}
	if _, nextErr := readIdentity(path + nextIdentitySuffix); nextErr != nil {
		return
	}
	if renameErr := os.Rename(path+nextIdentitySuffix, path); renameErr != nil {
		log.Printf("[SOVEREIGN-NODE] Warning: the waiting new key could not be put in place: %v", renameErr)
		return
	}
	syncDir(filepath.Dir(path))
	log.Printf("[SOVEREIGN-NODE] The identity was unusable (%v); using the new key that was waiting beside it", err)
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
