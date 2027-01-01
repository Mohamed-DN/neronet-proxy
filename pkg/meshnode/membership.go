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
	// Organization is the one whose lists count. Without it, that of the first list the node verifies.
	Organization string
	// VLESSDest is the server a VLESS gateway hands strangers to, host:port (SOVEREIGN_VLESS_DEST).
	VLESSDest string
}

// MembershipFromEnv reads SOVEREIGN_MEMBERSHIP_KEYS, SOVEREIGN_MEMBERSHIP_MODE ("enforce", the default, or "warn"),
// SOVEREIGN_MEMBERSHIP_ORG and SOVEREIGN_VLESS_DEST.
func MembershipFromEnv() (MembershipParams, error) {
	p := MembershipParams{
		KeysPath:     strings.TrimSpace(os.Getenv("SOVEREIGN_MEMBERSHIP_KEYS")),
		Organization: strings.TrimSpace(os.Getenv("SOVEREIGN_MEMBERSHIP_ORG")),
		VLESSDest:    strings.TrimSpace(os.Getenv("SOVEREIGN_VLESS_DEST")),
	}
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
	trusted   []sigbundle.Signer
	warnOnly  bool
	org       string
	vlessDest string
	path      string
	list      *membership.List
	self      string // this node's own key, in hexadecimal
	said      string
}

func newMembershipGuard(p MembershipParams, identityPath, self string) (*membershipGuard, error) {
	if p.KeysPath == "" {
		return nil, nil
	}
	trusted, err := membership.LoadTrusted(p.KeysPath)
	if err != nil {
		// Running on without the check would be the one thing whoever set it does not want.
		return nil, fmt.Errorf("the keys of the signed device list cannot be used: %w", err)
	}
	g := &membershipGuard{
		trusted: trusted, warnOnly: p.WarnOnly, org: p.Organization, vlessDest: p.VLESSDest, self: self,
		path: filepath.Join(filepath.Dir(netmapPathFor(identityPath)), membershipFileName),
	}
	stored, err := os.ReadFile(g.path)
	if err == nil {
		var list *membership.List
		if list, err = membership.Open(stored, trusted); err == nil {
			// Set by hand, the organization also ends the hold of the one the node was in before.
			if err = g.rightOrganization(list); err == nil {
				g.list = list
			}
		}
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
	pages, unsigned := g.list.Pages(g.self, doc.Self.DoorPages)
	filtered.Self.DoorPages, refused = pages, append(refused, unsigned...)
	shares, others := g.list.Shares(g.self, doc.Self.LANShares)
	filtered.Self.LANShares, refused = shares, append(refused, others...)
	if len(doc.Self.DoorLinks) > 0 || len(doc.Self.EntrancePages) > 0 {
		// The owner signs devices and pages, not links, so whoever controls the server could make one. DoorEntrances stay:
		// a device that is one gets even less than the others.
		filtered.Self.DoorLinks, filtered.Self.EntrancePages = nil, nil
		refused = append(refused, "links are not opened, no list has them")
	}
	if v := doc.Self.Vless; v != nil && v.Dest != g.vlessDest {
		// Xray connects whoever is not a device to this address. Chosen by the control plane, it could be a machine on
		// the gateway's own network. The VLESS id is also a secret the control plane knows, so serving such devices at
		// all is for the operator to say.
		filtered.Self.Vless = nil
		if g.vlessDest == "" {
			refused = append(refused, "VLESS devices are not served: set SOVEREIGN_VLESS_DEST to allow them")
		} else {
			refused = append(refused, fmt.Sprintf("VLESS devices are not served: the control plane's fallback server %q is not SOVEREIGN_VLESS_DEST", v.Dest))
		}
	}
	switch {
	case g.list == nil:
		note += "no device list signed by the owner has arrived, so no device is vouched for"
	case len(refused) > 0:
		note += fmt.Sprintf("under list %d of the owner: %s", g.list.Serial, strings.Join(refused, "; "))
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

// vouches reports whether every peer left in a document is what the owner signed for, its kind included.
func (g *membershipGuard) vouches() bool { return g != nil && !g.warnOnly }

func (g *membershipGuard) take(data []byte) error {
	next, err := membership.Open(data, g.trusted)
	if err != nil {
		return err
	}
	if err := g.rightOrganization(next); err != nil {
		return err
	}
	if g.list != nil {
		if next.Serial == g.list.Serial {
			return nil
		}
		if next.Serial < g.list.Serial {
			return fmt.Errorf("it is list %d, older than list %d kept here", next.Serial, g.list.Serial)
		}
	}
	g.list = next
	log.Printf("[SOVEREIGN-NODE] Signed device list %d of %q in force: %d device(s)", next.Serial, next.Organization, len(next.Devices))
	// Lost, it costs the protection against an older list after a restart, and nothing now.
	if err := writeFileWhole(g.path, data); err != nil {
		log.Printf("[SOVEREIGN-NODE] Could not keep the device list at %s: %v", g.path, err)
	}
	return nil
}

func (g *membershipGuard) rightOrganization(l *membership.List) error {
	want := g.org
	if want == "" && g.list != nil {
		want = g.list.Organization
	}
	if want != "" && l.Organization != want {
		return fmt.Errorf("it is for organization %q, not %q", l.Organization, want)
	}
	return nil
}

// writeFileWhole leaves the old file or the new one, also after a power cut: an emptied list would let an older one in.
func writeFileWhole(path string, data []byte) error {
	tmp := path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	if err = errors.Join(err, f.Sync(), f.Close()); err == nil {
		err = os.Rename(tmp, path)
	}
	if err != nil {
		_ = os.Remove(tmp)
		return err
	}
	syncDir(filepath.Dir(path))
	return nil
}

// withMembership asks the control plane to send the list.
func withMembership(c control.CapabilityDesc, p MembershipParams) control.CapabilityDesc {
	if p.KeysPath == "" {
		return c
	}
	c.Capabilities = append(append([]string(nil), c.Capabilities...), control.MembershipCapability, control.SignedPagesCapability,
		control.SignedHomesCapability)
	return c
}
