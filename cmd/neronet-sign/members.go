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

	"github.com/sovereign/proxy/v4/internal/durable"
	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/membership"
	"github.com/sovereign/proxy/v4/pkg/sigbundle"
)

// deviceExport is what the console answers at GET /api/organizations/{id}/device-list, and what the command
// scripts/device-list.js writes on its server. Only the second has the list that is there in Bundle.
type deviceExport struct {
	OrganizationID string `json:"organization_id"`
	Bundle         string `json:"bundle"`
	// Serial and SignedBy tell of that list without showing it: when it was signed, and the ids of the keys.
	Serial   uint64           `json:"serial"`
	SignedBy []string         `json:"signed_by"`
	Devices  []exportedDevice `json:"devices"`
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

// proposal is what the owner is asked to sign: the next list, and how it differs from the last one. The console's word is
// only a proposal here: the person signs what they recognise.
type proposal struct {
	list    *membership.List
	changes []change
	held    []membership.Device // left out: blocked, or waiting for approval
	notes   []note
	keptAt  string // where the copy for next time goes
}

type change struct {
	Kind    string // "new", "changed", "removed", or "same" where this computer cannot tell for sure
	Device  membership.Device
	Was     membership.Device
	Differs []string
}

// note is something to know before signing. The page says it in the person's language, by its code.
type note struct {
	Code string   `json:"code"`
	Args []string `json:"args,omitempty"`
	Text string   `json:"text"`
}

func (p *proposal) note(code, text string, args ...string) {
	said := make([]any, len(args))
	for i, a := range args {
		said[i] = a
	}
	p.notes = append(p.notes, note{Code: code, Args: args, Text: fmt.Sprintf(text, said...)})
}

// propose works out the next list.
func propose(export deviceExport, owner sigbundle.Signer, o membersOptions) (*proposal, error) {
	p := &proposal{keptAt: lastListPath(o.kept, export.OrganizationID)}
	before, highest, own, err := p.lastList([]sigbundle.Signer{owner}, o, export)
	if err != nil {
		return nil, err
	}
	p.list = &membership.List{Organization: export.OrganizationID, Serial: uint64(o.now.Unix())}
	if p.list.Serial <= highest {
		// The serial only has to grow. A list signed once with a clock far ahead must not end all later ones.
		p.list.Serial = highest + 1
		p.note("clock", "WARNING: the list before this one is dated %s, later than this computer's clock. Is the clock right?", date(highest))
	}
	for _, id := range o.except {
		if !slices.ContainsFunc(export.Devices, func(d exportedDevice) bool { return d.NodeID == id }) {
			return nil, fmt.Errorf("-except names %q, which is not among the devices", id)
		}
	}
	for _, d := range export.Devices {
		if d.Held {
			p.held = append(p.held, d.Device)
		} else if !slices.Contains(o.except, d.NodeID) {
			p.list.Devices = append(p.list.Devices, d.Device)
		}
	}
	for _, wait := range []struct {
		code, text string
		devices    []string
	}{
		{"homes_wait", "NOTE: no home network is on this list, so none opens: update %s first, then sign again.", export.HomesWaitFor},
		{"pages_wait", "NOTE: no web page is on this list, so a device that checks it opens none over https: update %s first, then sign again.", export.PagesWaitFor},
		{"home_addresses_wait", "NOTE: no home address of a service is on this list, so a gateway that checks it opens none from outside: update %s first, then sign again.", export.HomeAddressesWaitFor},
	} {
		if len(wait.devices) > 0 {
			p.note(wait.code, wait.text, fmt.Sprintf("%q", wait.devices))
		}
	}
	if err := p.list.Check(); err != nil {
		return nil, fmt.Errorf("%w (-except ID leaves a device out)", err)
	}

	old := map[string]membership.Device{}
	for _, d := range before.Devices {
		old[d.NodeID] = d
	}
	for _, d := range p.list.Devices {
		was, known := old[d.NodeID]
		delete(old, d.NodeID)
		switch {
		case !known:
			p.changes = append(p.changes, change{Kind: "new", Device: d})
		case !reflect.DeepEqual(was, d):
			p.changes = append(p.changes, change{Kind: "changed", Device: d, Was: was, Differs: differences(was, d)})
		case !own:
			p.changes = append(p.changes, change{Kind: "same", Device: d})
		}
	}
	for _, d := range before.Devices {
		if _, gone := old[d.NodeID]; gone {
			p.changes = append(p.changes, change{Kind: "removed", Device: d})
		}
	}
	return p, nil
}

// sign signs the list and keeps a copy, against which the next one is compared. When only the copy failed, the signed
// list comes with the error.
func (p *proposal) sign(key *sigbundle.PrivateKey) ([]byte, error) {
	data, err := membership.Sign(key, p.list)
	if err != nil {
		return nil, err
	}
	if err := keep(p.keptAt, data); err != nil {
		return data, fmt.Errorf("the list is signed, but no copy could be kept for next time: %w", err)
	}
	return data, nil
}

// signMembers shows in the terminal what a new list changes, and signs it when the owner agrees.
func signMembers(out io.Writer, key *sigbundle.PrivateKey, signer sigbundle.Signer, o membersOptions) error {
	raw, err := os.ReadFile(o.devices)
	if err != nil {
		return err
	}
	var export deviceExport
	if err := json.Unmarshal(raw, &export); err != nil {
		return fmt.Errorf("%s is not the console's list of devices: %w", o.devices, err)
	}
	p, err := propose(export, signer, o)
	if err != nil {
		return err
	}
	for _, n := range p.notes {
		_, _ = fmt.Fprintln(out, n.Text)
	}
	for _, d := range p.held {
		_, _ = fmt.Fprintf(out, "  left out  %s: it is blocked or waits for approval\n", describe(d))
	}
	changes := 0
	for _, c := range p.changes {
		switch c.Kind {
		case "same":
			_, _ = fmt.Fprintf(out, "  same      %s\n", describe(c.Device))
			continue
		case "changed":
			_, _ = fmt.Fprintf(out, "  CHANGED   %s\n       was  %s\n    differs  %s\n", describe(c.Device), describe(c.Was), strings.Join(c.Differs, ", "))
		default:
			_, _ = fmt.Fprintf(out, "  %-9s %s\n", strings.ToUpper(c.Kind), describe(c.Device))
		}
		changes++
	}
	_, _ = fmt.Fprintf(out, "%d device(s) in %q, %d change(s).\n", len(p.list.Devices), p.list.Organization, changes)
	if !o.yes {
		_, _ = fmt.Fprint(out, "Sign only what you recognise: compare the fingerprint with the one the device shows. Type yes to sign: ")
		line, _ := bufio.NewReader(o.answer).ReadString('\n')
		if strings.TrimSpace(line) != "yes" {
			return errors.New("nothing was signed")
		}
	}
	data, notKept := p.sign(key)
	if data == nil {
		return notKept
	}
	if err := writeNew(o.out, data, 0o644); err != nil {
		return err
	}
	_, _ = fmt.Fprintf(out, "signed list %d: %s\n", p.list.Serial, o.out)
	if notKept != nil {
		return fmt.Errorf("%w. Keep %s and name it with -previous", notKept, o.out)
	}
	return nil
}

// lastList is what the owner signed last, the highest serial seen, and whether the list comes from the owner's own
// computer. The console returns
// a list too, but it can return an old one: everything taken off since would then look as if it had always been there.
func (p *proposal) lastList(owner []sigbundle.Signer, o membersOptions, export deviceExport) (*membership.List, uint64, bool, error) {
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
	path := p.keptAt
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
			p.note("console_list_unusable", "WARNING: %s. It is ignored. That is normal only if you replaced your key.\n"+
				"If the console refuses your new list as older, delete the one it has first.", err.Error())
			consoles = nil
		}
	}
	// Without the list itself its serial is the console's word: enough for a warning, not for the serial of the next one.
	told := uint64(0)
	switch {
	case consoles != nil:
		told = consoles.Serial
	case export.Bundle != "" || export.Serial == 0:
	case len(export.SignedBy) > 0 && !signedByOne(owner, export.SignedBy):
		p.note("console_list_unusable", "WARNING: %s. It is ignored. That is normal only if you replaced your key.\n"+
			"If the console refuses your new list as older, delete the one it has first.", "the console's list is not signed with your key")
	default:
		told = export.Serial
	}
	switch {
	case own == nil && told == 0:
		p.note("first", "There is no signed list before this one, so every device is new.")
		return &membership.List{}, 0, true, nil
	case own == nil:
		p.note("no_copy", "WARNING: this computer has no copy of the last list. The console says it is the one signed %s.\n"+
			"If you signed a later one, stop here and name it with -previous. Every device is shown, also those that did not change.",
			date(told))
		if consoles == nil {
			return &membership.List{}, 0, false, nil
		}
		return consoles, consoles.Serial, false, nil
	case told < own.Serial:
		p.note("console_behind", "WARNING: the console did not return your last list, signed %s. If you did upload it, someone replaced it.",
			date(own.Serial))
	case told > own.Serial:
		p.note("console_ahead", "The console has a later list than this computer, signed %s. If you did not sign it elsewhere, stop here: someone has your key.",
			date(told))
	}
	highest := own.Serial
	if consoles != nil {
		highest = max(highest, consoles.Serial)
	}
	return own, highest, true, nil
}

func signedByOne(owner []sigbundle.Signer, ids []string) bool {
	return slices.ContainsFunc(owner, func(s sigbundle.Signer) bool {
		return slices.ContainsFunc(s.Keys, func(k sigbundle.PublicKey) bool { return slices.Contains(ids, k.ID()) })
	})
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
	return durable.Write(path, data, 0o600)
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
