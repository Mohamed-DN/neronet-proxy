package main

import (
	"bytes"
	"os"
	"path/filepath"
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
		err := signMembers(&shown, key, signer, membersOptions{devices: in, previous: previous, out: out, answer: strings.NewReader(answer), now: at})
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

	other, _ := sigbundle.GenerateKey()
	forged, _ := membership.Sign(other, &membership.List{Organization: "org", Serial: 1})
	path := filepath.Join(dir, "forged.json")
	_ = os.WriteFile(path, forged, 0o600)
	if _, _, err := sign("yes\n", path, device("a", "1", "")); err == nil {
		t.Error("a previous list by someone else was accepted")
	}
}
