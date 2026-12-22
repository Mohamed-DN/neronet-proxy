package main

import (
	"bufio"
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
}

type exportedDevice struct {
	membership.Device
	Held bool `json:"held"`
}

type membersOptions struct {
	devices, previous, out string
	except                 []string
	yes                    bool
	answer                 io.Reader
	now                    time.Time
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

	signedBefore := []byte(export.Bundle)
	if o.previous != "" {
		if signedBefore, err = os.ReadFile(o.previous); err != nil {
			return err
		}
	}
	before := &membership.List{}
	if len(signedBefore) > 0 {
		if before, err = membership.Open(signedBefore, []sigbundle.Signer{signer}); err != nil {
			return fmt.Errorf("the list before this one: %w", err)
		}
		if before.Organization != export.OrganizationID {
			return fmt.Errorf("the list before this one is for organization %q, not %q", before.Organization, export.OrganizationID)
		}
	} else {
		fmt.Fprintln(out, "There is no signed list before this one, so every device is new.")
	}

	next := &membership.List{Organization: export.OrganizationID, Serial: uint64(o.now.Unix())}
	if next.Serial <= before.Serial {
		return errors.New("the list before this one is newer than this computer's clock: set the clock")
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
	if err := next.Check(); err != nil {
		return err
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
			fmt.Fprintf(out, "  CHANGED   %s\n       was  %s\n", describe(d), describe(was))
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
	fmt.Fprintf(out, "%d device(s) in %s, %d change(s).\n", len(next.Devices), next.Organization, changes)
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
	return nil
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
	for _, trait := range []struct {
		on   bool
		text string
	}{{d.Exit, "internet exit"}, {d.Gateway, "gateway for profile devices"}, {d.Profile, "profile device"}} {
		if trait.on {
			parts = append(parts, trait.text)
		}
	}
	return strings.Join(parts, ", ")
}
