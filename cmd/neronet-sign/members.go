package main

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"reflect"
	"slices"
	"strings"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/membership"
	"github.com/sovereign/proxy/v4/pkg/sigbundle"
)

// deviceExport is what the console answers at GET /api/organizations/{id}/device-list.
type deviceExport struct {
	OrganizationID string           `json:"organization_id"`
	Bundle         string           `json:"bundle"`
	Devices        []exportedDevice `json:"devices"`
	// HomesWaitFor are the devices that would refuse a list with a home network on it (ADR 0061).
	HomesWaitFor []string `json:"homes_wait_for"`
	// PagesWaitFor are those that would refuse one with a page (ADR 0064).
	PagesWaitFor []string `json:"pages_wait_for"`
	// HomeAddressesWaitFor are those that would refuse one with a home address (ADR 0067).
	HomeAddressesWaitFor []string `json:"home_addresses_wait_for"`
}

type exportedDevice struct {
	membership.Device
	Held bool `json:"held"`
}

type membersOptions struct {
	devices, previous, out string
	// kept is where the copies of signed lists go: this name with an ending for each organization.
	kept   string
	except []string
	yes    bool
	answer io.Reader
	now    time.Time
}

// signMembers shows what a new list changes and signs it when the owner agrees. The console's word is only a
// proposal here: the person signs what they recognise.
func signMembers(out io.Writer, key *sigbundle.PrivateKey, signer sigbundle.Signer, o membersOptions) error {
	raw, err := os.ReadFile(o.devices)
	if err != nil {
		return err
	}
	var export deviceExport
	if err := json.Unmarshal(raw, &export); err != nil {
		return fmt.Errorf("%s is not the console's list of devices: %w", o.devices, err)
	}

	keptAt := lastListPath(o.kept, export.OrganizationID)
	before, highest, own, err := lastList(out, []sigbundle.Signer{signer}, o, keptAt, export)
	if err != nil {
		return err
	}

	next := &membership.List{Organization: export.OrganizationID, Serial: uint64(o.now.Unix())}
	if next.Serial <= highest {
		// The serial only has to grow. A list signed once with a clock far ahead must not end all later ones.
		next.Serial = highest + 1
		fmt.Fprintf(out, "WARNING: the list before this one is dated %s, later than this computer's clock. Is the clock right?\n", date(highest))
	}
	for _, id := range o.except {
		if !slices.ContainsFunc(export.Devices, func(d exportedDevice) bool { return d.NodeID == id }) {
			return fmt.Errorf("-except names %q, which is not among the devices", id)
		}
	}
	for _, d := range export.Devices {
		if d.Held {
			fmt.Fprintf(out, "  left out  %s: it is blocked or waits for approval\n", describe(d.Device))
		} else if !slices.Contains(o.except, d.NodeID) {
			next.Devices = append(next.Devices, d.Device)
		}
	}
	if len(export.HomesWaitFor) > 0 {
		_, _ = fmt.Fprintf(out, "NOTE: no home network is on this list, so none opens: update %q first, then sign again.\n", export.HomesWaitFor)
	}
	if len(export.PagesWaitFor) > 0 {
		_, _ = fmt.Fprintf(out, "NOTE: no web page is on this list, so a device that checks it opens none over https: update %q first, then sign again.\n", export.PagesWaitFor)
	}
	if len(export.HomeAddressesWaitFor) > 0 {
		_, _ = fmt.Fprintf(out, "NOTE: no home address of a service is on this list, so a gateway that checks it opens none from outside: update %q first, then sign again.\n", export.HomeAddressesWaitFor)
	}
	if err := next.Check(); err != nil {
		return fmt.Errorf("%w (-except ID leaves a device out)", err)
	}

	old := map[string]membership.Device{}
	for _, d := range before.Devices {
		old[d.NodeID] = d
	}
	changes := 0
	for _, d := range next.Devices {
		was, known := old[d.NodeID]
		delete(old, d.NodeID)
		switch {
		case !known:
			fmt.Fprintf(out, "  NEW       %s\n", describe(d))
		case !reflect.DeepEqual(was, d):
			fmt.Fprintf(out, "  CHANGED   %s\n       was  %s\n    differs  %s\n", describe(d), describe(was), strings.Join(differences(was, d), ", "))
		case !own:
			fmt.Fprintf(out, "  same      %s\n", describe(d))
			continue
		default:
			continue
		}
		changes++
	}
	for _, d := range before.Devices {
		if _, gone := old[d.NodeID]; gone {
			fmt.Fprintf(out, "  REMOVED   %s\n", describe(d))
			changes++
		}
	}
	fmt.Fprintf(out, "%d device(s) in %q, %d change(s).\n", len(next.Devices), next.Organization, changes)
	if !o.yes {
		fmt.Fprint(out, "Sign only what you recognise: compare the fingerprint with the one the device shows. Type yes to sign: ")
		line, _ := bufio.NewReader(o.answer).ReadString('\n')
		if strings.TrimSpace(line) != "yes" {
			return errors.New("nothing was signed")
		}
	}
	data, err := membership.Sign(key, next)
	if err != nil {
		return err
	}
	if err := writeNew(o.out, data, 0o644); err != nil {
		return err
	}
	fmt.Fprintf(out, "signed list %d: %s\n", next.Serial, o.out)
	if err := keep(keptAt, data); err != nil {
		return fmt.Errorf("the list is signed, but no copy could be kept for next time: %w. Keep %s and name it with -previous", err, o.out)
	}
	return nil
}

// lastList is what the owner signed last, the highest serial seen, and whether the list comes from the owner's own
// computer. The console returns
// a list too, but it can return an old one: everything taken off since would then look as if it had always been there.
func lastList(out io.Writer, owner []sigbundle.Signer, o membersOptions, keptAt string, export deviceExport) (*membership.List, uint64, bool, error) {
	open := func(data []byte, whose string) (*membership.List, error) {
		l, err := membership.Open(data, owner)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", whose, err)
		}
		if l.Organization != export.OrganizationID {
			return nil, fmt.Errorf("%s is for organization %q, not %q", whose, l.Organization, export.OrganizationID)
		}
		return l, nil
	}
	var own, consoles *membership.List
	path := keptAt
	if o.previous != "" {
		path = o.previous
	}
	data, err := os.ReadFile(path)
	if err == nil {
		own, err = open(data, path)
	} else if o.previous == "" && errors.Is(err, os.ErrNotExist) {
		err = nil
	}
	if err != nil {
		return nil, 0, false, fmt.Errorf("the copy of your last list cannot be used: %w. If you replaced your key since, move %s away", err, path)
	}
	if export.Bundle != "" {
		if consoles, err = open([]byte(export.Bundle), "the console's list"); err != nil {
			// It must not stop the owner: after a lost key this is what the console has, and anyone who can upload
			// could put nonsense there.
			fmt.Fprintf(out, "WARNING: %v. It is ignored. That is normal only if you replaced your key.\n"+
				"If the console refuses your new list as older, delete the one it has first.\n", err)
			consoles = nil
		}
	}
	switch {
	case own == nil && consoles == nil:
		fmt.Fprintln(out, "There is no signed list before this one, so every device is new.")
		return &membership.List{}, 0, true, nil
	case own == nil:
		fmt.Fprintf(out, "WARNING: this computer has no copy of the last list. The console says it is number %d, signed %s.\n"+
			"If you signed a later one, stop here and name it with -previous. Every device is shown, also those that did not change.\n",
			consoles.Serial, date(consoles.Serial))
		return consoles, consoles.Serial, false, nil
	case consoles == nil || consoles.Serial < own.Serial:
		fmt.Fprintf(out, "WARNING: the console did not return your last list, number %d signed %s. If you did upload it, someone replaced it.\n",
			own.Serial, date(own.Serial))
	case consoles.Serial > own.Serial:
		fmt.Fprintf(out, "The console has a later list than this computer, number %d signed %s. If you did not sign it elsewhere, stop here: someone has your key.\n",
			consoles.Serial, date(consoles.Serial))
	}
	highest := own.Serial
	if consoles != nil {
		highest = max(highest, consoles.Serial)
	}
	return own, highest, true, nil
}

func date(serial uint64) string {
	return time.Unix(int64(serial), 0).UTC().Format("2006-01-02 15:04 UTC")
}

// lastListPath names the copy by a hash: the organization's id comes from the console and could be a path.
func lastListPath(base, organization string) string {
	sum := sha256.Sum256([]byte(organization))
	return base + ".last-" + hex.EncodeToString(sum[:6]) + ".json"
}

func keep(path string, data []byte) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// differences names the fields that changed. The VLESS id needs it most: it is a secret, so only its hash is shown.
func differences(was, is membership.Device) []string {
	var out []string
	a, b := reflect.ValueOf(was), reflect.ValueOf(is)
	for i := range a.NumField() {
		if !reflect.DeepEqual(a.Field(i).Interface(), b.Field(i).Interface()) {
			name, _, _ := strings.Cut(a.Type().Field(i).Tag.Get("json"), ",")
			out = append(out, name)
		}
	}
	return out
}

// describe quotes what came from the console: a name must not be able to redraw the terminal.
func describe(d membership.Device) string {
	fingerprint := "unusable key"
	var key [32]byte
	if n, err := hex.Decode(key[:], []byte(d.PublicKeyHex)); err == nil && n == len(key) {
		fingerprint = control.KeyFingerprint(key)
	}
	parts := []string{fmt.Sprintf("%q (%q)", d.Name, d.NodeID), "key " + fingerprint, fmt.Sprintf("addresses %q", d.Addresses)}
	if len(d.Routes) > 0 {
		parts = append(parts, fmt.Sprintf("carries %q", d.Routes))
	}
	for _, h := range d.Homes {
		parts = append(parts, fmt.Sprintf("answers for %q at home with port %d", h.At, h.Port))
	}
	for _, p := range d.Pages {
		page := fmt.Sprintf("opens %q (%s) from %q", p.Name, p.At, p.Scheme+"://"+p.Address)
		if len(p.Keys) > 0 {
			page += fmt.Sprintf(" with key %q", p.Keys)
		}
		if p.OtherOrigins {
			page += ", which other pages may change"
		}
		parts = append(parts, page)
	}
	for _, trait := range []struct {
		on   bool
		text string
	}{{d.Exit, "internet exit"}, {d.Gateway, "gateway for profile devices"}, {d.Profile, "profile device"}} {
		if trait.on {
			parts = append(parts, trait.text)
		}
	}
	if d.VLESSSHA256 != "" {
		parts = append(parts, "enters with a VLESS id, hash "+d.VLESSSHA256[:12])
	}
	return strings.Join(parts, ", ")
}
