package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/membership"
	"github.com/sovereign/proxy/v4/pkg/sigbundle"
)

func TestSignMembersShowsWhatChangesAndAsks(t *testing.T) {
	dir := t.TempDir()
	key, _ := sigbundle.GenerateKey()
	signer := key.Signer("owner")
	device := func(id, digit, more string) string {
		return `{"node_id":"` + id + `","name":"n\u001b[2J` + id + `","public_key_hex":"` + strings.Repeat(digit, 64) + `","addresses":["100.64.0.` + digit + `/32"],"created_at":"x"` + more + `}`
	}
	at := time.Unix(1_800_000_000, 0)
	sign := func(answer, previous string, devices ...string) (string, *membership.List, error) {
		t.Helper()
		at = at.Add(time.Minute)
		in, out := filepath.Join(dir, "devices.json"), filepath.Join(dir, at.Format("150405")+".json")
		doc := `{"organization_id":"org","devices":[` + strings.Join(devices, ",") + `]}`
		if err := os.WriteFile(in, []byte(doc), 0o600); err != nil {
			t.Fatal(err)
		}
		var shown bytes.Buffer
		err := signMembers(&shown, key, signer, membersOptions{devices: in, previous: previous, kept: filepath.Join(dir, "key"), out: out, answer: strings.NewReader(answer), now: at})
		if err != nil {
			if _, statErr := os.Stat(out); statErr == nil {
				t.Error("a list was written although nothing was signed")
			}
			return shown.String(), nil, err
		}
		data, _ := os.ReadFile(out)
		list, err := membership.Open(data, []sigbundle.Signer{signer})
		if err != nil {
			t.Fatal(err)
		}
		return shown.String(), list, nil
	}

	if _, _, err := sign("no\n", "", device("a", "1", "")); err == nil {
		t.Fatal("signed without a yes")
	}
	shown, list, err := sign("yes\n", "", device("a", "1", ""), device("b", "2", ""), device("w", "3", `,"held":true`))
	if err != nil || len(list.Devices) != 2 {
		t.Fatalf("%v %+v", err, list)
	}
	if strings.Contains(shown, "\x1b") || !strings.Contains(shown, "left out") || strings.Count(shown, "NEW") != 2 {
		t.Fatalf("shown: %q", shown)
	}

	first := filepath.Join(dir, at.Format("150405")+".json")
	shown, _, err = sign("yes\n", first, device("a", "4", ""), device("c", "5", `,"exit":true`))
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"CHANGED   ", "NEW       ", "REMOVED   ", "internet exit", "3 change(s)"} {
		if !strings.Contains(shown, want) {
			t.Errorf("%q is not shown in %q", want, shown)
		}
	}

	page := func(program string) string {
		return `,"pages":[{"name":"photos.example.org","at":"100.127.0.1","scheme":"http","address":"` + program + `"}]`
	}
	second := filepath.Join(dir, at.Format("150405")+".json")
	if _, _, err = sign("yes\n", second, device("a", "4", page("127.0.0.1:2342"))); err != nil {
		t.Fatal(err)
	}
	third := filepath.Join(dir, at.Format("150405")+".json")
	shown, _, err = sign("yes\n", third, device("a", "4", page("127.0.0.1:9200")))
	if err != nil || !strings.Contains(shown, `opens "photos.example.org" (100.127.0.1) from "http://127.0.0.1:9200"`) || !strings.Contains(shown, "differs  pages") {
		t.Errorf("another program behind a page is shown as %q, %v", shown, err)
	}
	fourth := filepath.Join(dir, at.Format("150405")+".json")
	shown, list, err = sign("yes\n", fourth, device("a", "4", `,"homes":[{"at":"192.168.1.178:445","port":4451}]`))
	if err != nil || !strings.Contains(shown, `answers for "192.168.1.178:445" at home with port 4451`) || !strings.Contains(shown, "differs  pages, homes") ||
		len(list.Devices[0].Homes) != 1 {
		t.Errorf("a home address is shown as %q, %v", shown, err)
	}

	other, _ := sigbundle.GenerateKey()
	forged, _ := membership.Sign(other, &membership.List{Organization: "org", Serial: 1})
	path := filepath.Join(dir, "forged.json")
	_ = os.WriteFile(path, forged, 0o600)
	if _, _, err := sign("yes\n", path, device("a", "1", "")); err == nil {
		t.Error("a previous list by someone else was accepted")
	}
}

// The console returns the last list, and could return an older one to bring back a device that was taken off.
func TestSignMembersTrustsItsOwnCopyOfTheLastList(t *testing.T) {
	dir := t.TempDir()
	key, _ := sigbundle.GenerateKey()
	signer := key.Signer("owner")
	device := func(id, digit string) membership.Device {
		return membership.Device{NodeID: id, PublicKeyHex: strings.Repeat(digit, 64), Addresses: []string{"100.64.0." + digit + "/32"}}
	}
	at := time.Unix(1_800_000_000, 0)
	step := 0
	sign := func(kept, bundle string, devices ...membership.Device) (string, string, error) {
		t.Helper()
		step++
		in, out := filepath.Join(dir, "devices.json"), filepath.Join(dir, fmt.Sprintf("out%d.json", step))
		doc, _ := json.Marshal(map[string]any{"organization_id": "org", "bundle": bundle, "devices": devices})
		if err := os.WriteFile(in, doc, 0o600); err != nil {
			t.Fatal(err)
		}
		var shown bytes.Buffer
		err := signMembers(&shown, key, signer, membersOptions{devices: in, kept: kept, out: out, yes: true, now: at.Add(time.Duration(step) * time.Minute)})
		data, _ := os.ReadFile(out)
		return shown.String(), string(data), err
	}
	expect := func(shown string, wanted ...string) {
		t.Helper()
		for _, w := range wanted {
			if !strings.Contains(shown, w) {
				t.Errorf("%q is not shown in %q", w, shown)
			}
		}
	}
	home := filepath.Join(dir, "owner.key")
	laptop, stolen := device("laptop", "1"), device("stolen", "2")

	_, old, err := sign(home, "", laptop, stolen)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err = sign(home, old, laptop); err != nil {
		t.Fatal(err)
	}
	shown, _, err := sign(home, old, laptop, stolen)
	if err != nil {
		t.Fatal(err)
	}
	expect(shown, "WARNING", "NEW       ", "stolen", "1 change(s)")

	shown, _, err = sign(filepath.Join(dir, "elsewhere.key"), old, laptop, stolen)
	if err != nil {
		t.Fatal(err)
	}
	expect(shown, "WARNING", "same      ", "laptop", "stolen", "2027-01-15")

	// A VLESS id is a secret, so what changed has to be said in words.
	phone := device("phone", "3")
	phone.Profile, phone.VLESSSHA256 = true, strings.Repeat("a", 64)
	if _, _, err = sign(home, "", laptop, phone); err != nil {
		t.Fatal(err)
	}
	phone.VLESSSHA256 = strings.Repeat("b", 64)
	shown, _, err = sign(home, "", laptop, phone)
	if err != nil {
		t.Fatal(err)
	}
	expect(shown, "differs  vless_sha256", "hash aaaaaaaaaaaa", "hash bbbbbbbbbbbb")
}

// A session is not given the list that is there, only when it was signed and by whom (ADR 0098).
func TestSignMembersKnowsTheConsolesListByItsSerial(t *testing.T) {
	dir := t.TempDir()
	key, _ := sigbundle.GenerateKey()
	other, _ := sigbundle.GenerateKey()
	signer := key.Signer("owner")
	ids := func(s sigbundle.Signer) []string { return []string{s.Keys[0].ID(), s.Keys[1].ID()} }
	kept := filepath.Join(dir, "key")
	at := time.Unix(1_800_000_000, 0)
	review := func(kept string, serial uint64, by []string) *proposal {
		t.Helper()
		raw, _ := json.Marshal(map[string]any{"organization_id": "org", "bundle": "", "serial": serial, "signed_by": by,
			"devices": []membership.Device{{NodeID: "laptop", PublicKeyHex: strings.Repeat("1", 64), Addresses: []string{"100.64.0.1/32"}}}})
		var export deviceExport
		if err := json.Unmarshal(raw, &export); err != nil {
			t.Fatal(err)
		}
		at = at.Add(time.Minute)
		p, err := propose(export, signer, membersOptions{kept: kept, now: at})
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	first := review(kept, 0, nil)
	if _, err := first.sign(key); err != nil {
		t.Fatal(err)
	}
	mine := first.list.Serial
	for name, c := range map[string]struct {
		kept   string
		serial uint64
		by     []string
		notes  []string
		kinds  int
	}{
		"nothing there":         {filepath.Join(dir, "elsewhere"), 0, nil, []string{"first"}, 1},
		"the last one":          {kept, mine, ids(signer), nil, 0},
		"an earlier one":        {kept, mine - 5, ids(signer), []string{"console_behind"}, 0},
		"a later one":           {kept, mine + 1<<40, ids(signer), []string{"console_ahead"}, 0},
		"another key's":         {kept, mine, ids(other.Signer("other")), []string{"console_list_unusable", "console_behind"}, 0},
		"no copy here":          {filepath.Join(dir, "elsewhere"), mine, ids(signer), []string{"no_copy"}, 1},
		"none, but one is kept": {kept, 0, nil, []string{"console_behind"}, 0},
	} {
		p := review(c.kept, c.serial, c.by)
		var codes []string
		for _, n := range p.notes {
			codes = append(codes, n.Code)
		}
		if !slices.Equal(codes, c.notes) || len(p.changes) != c.kinds {
			t.Errorf("%s: notes %q, %d change(s)", name, codes, len(p.changes))
		}
		if p.list.Serial != uint64(at.Unix()) {
			t.Errorf("%s: a serial that nobody signed decided about the next one", name)
		}
	}
}

// After a lost key the console still has the old key's list; and anyone who may upload can leave nonsense there.
func TestSignMembersIsNotStoppedByTheConsolesList(t *testing.T) {
	dir := t.TempDir()
	lost, _ := sigbundle.GenerateKey()
	key, _ := sigbundle.GenerateKey()
	old, _ := membership.Sign(lost, &membership.List{Organization: "org", Serial: 1})
	for i, bundle := range []string{string(old), "nonsense"} {
		in := filepath.Join(dir, "devices.json")
		doc, _ := json.Marshal(map[string]any{"organization_id": "org", "bundle": bundle, "devices": []membership.Device{
			{NodeID: "laptop", PublicKeyHex: strings.Repeat("1", 64), Addresses: []string{"100.64.0.1/32"}}}})
		_ = os.WriteFile(in, doc, 0o600)
		var shown bytes.Buffer
		o := membersOptions{devices: in, kept: filepath.Join(dir, fmt.Sprintf("key%d", i)), out: filepath.Join(dir, fmt.Sprintf("out%d", i)), yes: true, now: time.Now()}
		if err := signMembers(&shown, key, key.Signer("owner"), o); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(shown.String(), "WARNING") || !strings.Contains(shown.String(), "NEW       ") {
			t.Errorf("shown: %q", shown.String())
		}
	}
}

func TestSignMembersAfterAListFromAFastClock(t *testing.T) {
	dir := t.TempDir()
	key, _ := sigbundle.GenerateKey()
	signer := key.Signer("owner")
	in := filepath.Join(dir, "devices.json")
	_ = os.WriteFile(in, []byte(`{"organization_id":"org","devices":[]}`), 0o600)
	for i, year := range []int{2050, 2027} {
		var shown bytes.Buffer
		out := filepath.Join(dir, fmt.Sprintf("%d.json", i))
		err := signMembers(&shown, key, signer, membersOptions{devices: in, kept: filepath.Join(dir, "k"), out: out, yes: true, now: time.Date(year, 1, 1, 0, 0, 0, 0, time.UTC)})
		if err != nil {
			t.Fatal(err)
		}
		data, _ := os.ReadFile(out)
		list, err := membership.Open(data, []sigbundle.Signer{signer})
		want := uint64(time.Date(2050, 1, 1, 0, 0, 0, 0, time.UTC).Unix() + int64(i))
		if err != nil || list.Serial != want {
			t.Fatalf("list %d: %v, serial %d, want %d", i, err, list.Serial, want)
		}
	}
}
