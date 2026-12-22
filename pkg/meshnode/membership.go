package meshnode

import (
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/membership"
	"github.com/sovereign/proxy/v4/pkg/sigbundle"
)

// Checking the control plane's peers against the owner's signed list (ADR 0047).
//
// The node keeps the newest list it has verified, next to the netmap. A control plane that sends an older one, a
// broken one or none is answered with the one kept here: it cannot bring back a device the owner has taken off.

const membershipFileName = "membership.json"

// MembershipParams say whose list the node obeys. Without KeysPath it obeys none, as before.
type MembershipParams struct {
	// KeysPath is a file with the owner's public key, or several.
	KeysPath string
	// WarnOnly logs what would be refused and refuses nothing: for trying it out.
	WarnOnly bool
}

// MembershipFromEnv reads SOVEREIGN_MEMBERSHIP_KEYS and SOVEREIGN_MEMBERSHIP_MODE ("enforce", the default, or "warn").
func MembershipFromEnv() (MembershipParams, error) {
	p := MembershipParams{KeysPath: strings.TrimSpace(os.Getenv("SOVEREIGN_MEMBERSHIP_KEYS"))}
	switch mode := strings.TrimSpace(os.Getenv("SOVEREIGN_MEMBERSHIP_MODE")); mode {
	case "", "enforce":
	case "warn":
		p.WarnOnly = true
	default:
		return p, fmt.Errorf("SOVEREIGN_MEMBERSHIP_MODE is %q: use enforce or warn", mode)
	}
	return p, nil
}

// membershipGuard is nil on a node that obeys no list. Callers hold the manager's applyMu.
type membershipGuard struct {
	trusted  []sigbundle.Signer
	warnOnly bool
	path     string
	list     *membership.List
	said     string
}

func newMembershipGuard(p MembershipParams, identityPath string) (*membershipGuard, error) {
	if p.KeysPath == "" {
		return nil, nil
	}
	trusted, err := membership.LoadTrusted(p.KeysPath)
	if err != nil {
		// Running on without the check would be the one thing whoever set it does not want.
		return nil, fmt.Errorf("the keys of the signed device list cannot be used: %w", err)
	}
	g := &membershipGuard{trusted: trusted, warnOnly: p.WarnOnly, path: filepath.Join(filepath.Dir(netmapPathFor(identityPath)), membershipFileName)}
	stored, err := os.ReadFile(g.path)
	if err == nil {
		g.list, err = membership.Open(stored, trusted)
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		log.Printf("[SOVEREIGN-NODE] The stored device list is not used: %v", err)
	}
	return g, nil
}

// admit takes in the list the document carries, if it is newer, and returns the document without what the list in
// force does not vouch for.
func (g *membershipGuard) admit(doc *control.NetmapResponse) *control.NetmapResponse {
	if g == nil {
		return doc
	}
	note := ""
	if doc.MembershipList != "" {
		if err := g.take([]byte(doc.MembershipList)); err != nil {
			note = fmt.Sprintf("the control plane's device list is not used: %v; ", err)
		}
	}
	filtered, refused := g.list.Filter(doc)
	switch {
	case g.list == nil:
		note += "no device list signed by the owner has arrived, so no device is vouched for"
	case len(refused) > 0:
		note += fmt.Sprintf("list %d of the owner refuses: %s", g.list.Serial, strings.Join(refused, "; "))
	}
	if note != g.said {
		g.said = note
		if note != "" {
			mode := ""
			if g.warnOnly {
				mode = " (only a warning: SOVEREIGN_MEMBERSHIP_MODE=warn)"
			}
			log.Printf("[SOVEREIGN-NODE] WARNING: signed device list: %s%s", note, mode)
		}
	}
	if g.warnOnly {
		return doc
	}
	return filtered
}

func (g *membershipGuard) take(data []byte) error {
	next, err := membership.Open(data, g.trusted)
	if err != nil {
		return err
	}
	if g.list != nil {
		if next.Organization != g.list.Organization {
			return fmt.Errorf("it is for organization %q, not %q", next.Organization, g.list.Organization)
		}
		if next.Serial == g.list.Serial {
			return nil
		}
		if next.Serial < g.list.Serial {
			return fmt.Errorf("it is list %d, older than list %d kept here", next.Serial, g.list.Serial)
		}
	}
	g.list = next
	log.Printf("[SOVEREIGN-NODE] Signed device list %d of %s in force: %d device(s)", next.Serial, next.Organization, len(next.Devices))
	// Lost, it costs the protection against an older list after a restart, and nothing now.
	if err := writeFileWhole(g.path, data); err != nil {
		log.Printf("[SOVEREIGN-NODE] Could not keep the device list at %s: %v", g.path, err)
	}
	return nil
}

func writeFileWhole(path string, data []byte) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// withMembership asks the control plane to send the list.
func withMembership(c control.CapabilityDesc, p MembershipParams) control.CapabilityDesc {
	if p.KeysPath == "" {
		return c
	}
	c.Capabilities = append(append([]string(nil), c.Capabilities...), control.MembershipCapability)
	return c
}
