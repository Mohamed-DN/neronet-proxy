package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/membership"
	"github.com/sovereign/proxy/v4/pkg/sigbundle"
)

func TestThePageMakesAKeyAndSignsWhatItShowed(t *testing.T) {
	at := time.Unix(1_800_000_000, 0)
	page := &signPage{dir: filepath.Join(t.TempDir(), "signing"), now: func() time.Time { at = at.Add(time.Minute); return at }}
	ask := func(path string, in, out any) string {
		t.Helper()
		method, body := http.MethodGet, ""
		if in != nil {
			b, _ := json.Marshal(in)
			method, body = http.MethodPost, string(b)
		}
		r := httptest.NewRequest(method, "http://127.0.0.1:7643"+path, strings.NewReader(body))
		r.Header.Set("X-NeroNet-Sign", "1")
		w := httptest.NewRecorder()
		page.ServeHTTP(w, r)
		var p pageProblem
		if w.Code != http.StatusOK {
			_ = json.Unmarshal(w.Body.Bytes(), &p)
			return p.Code
		}
		if err := json.Unmarshal(w.Body.Bytes(), out); err != nil {
			t.Fatal(err)
		}
		return ""
	}
	const pass = "correct horse battery"
	device := func(id, digit string) map[string]any {
		return map[string]any{"node_id": id, "name": id, "public_key_hex": strings.Repeat(digit, 64), "addresses": []string{"100.64.0." + digit + "/32"}}
	}
	list := func(bundle string, devices ...map[string]any) map[string]any {
		return map[string]any{"organization_id": "org", "bundle": bundle, "devices": devices}
	}
	var key *pageKey
	if code := ask("/api/key", nil, &key); code != "" || key != nil {
		t.Fatalf("before there is a key: %q %+v", code, key)
	}
	if code := ask("/api/review", map[string]any{"list": list("", device("a", "1"))}, nil); code != "no_key" {
		t.Errorf("a list without a key: %q", code)
	}
	if code := ask("/api/key", map[string]string{"passphrase": "short"}, nil); code != "short" {
		t.Errorf("a short passphrase: %q", code)
	}
	if code := ask("/api/key", map[string]string{"passphrase": pass}, &key); code != "" || key == nil || key.ID == "" {
		t.Fatalf("%q %+v", code, key)
	}
	was, _ := os.ReadFile(key.Path)
	if code := ask("/api/key", map[string]string{"passphrase": pass}, nil); code == "" {
		t.Error("a second key was made")
	}
	// The encrypted key is for whoever knows the passphrase, not for every program of this computer.
	if code := ask("/api/copy", map[string]string{"passphrase": "something else"}, nil); code != "passphrase" {
		t.Errorf("a copy without the passphrase: %q", code)
	}
	var copied struct{ Copy string }
	var compared struct{ Same bool }
	if code := ask("/api/copy", map[string]string{"passphrase": pass}, &copied); code != "" || copied.Copy != string(was) {
		t.Fatalf("the copy: %q", code)
	}
	if ask("/api/compare", map[string]string{"copy": copied.Copy}, &compared); !compared.Same {
		t.Error("the copy is not the same")
	}
	if ask("/api/compare", map[string]string{"copy": copied.Copy + " "}, &compared); compared.Same {
		t.Error("something else passes for the copy")
	}

	held := device("w", "3")
	held["held"] = true
	var shown pageReview
	if code := ask("/api/review", map[string]any{"list": list("", device("a", "1"), device("b", "2"), held)}, &shown); code != "" {
		t.Fatal(code)
	}
	if shown.Devices != 2 || len(shown.Changes) != 2 || len(shown.Held) != 1 || shown.Changes[0].Device.Fingerprint == "" || shown.Notes[0].Code != "first" {
		t.Fatalf("%+v", shown)
	}
	stale := shown.Shown
	if code := ask("/api/review", map[string]any{"list": list("", device("a", "1"), device("b", "2"), held), "except": []string{"b"}}, &shown); code != "" || shown.Devices != 1 {
		t.Fatalf("%q %+v", code, shown)
	}
	if code := ask("/api/sign", map[string]string{"shown": stale, "passphrase": pass}, nil); code != "shown_again" {
		t.Errorf("a list that is no longer on the page: %q", code)
	}
	if code := ask("/api/sign", map[string]string{"shown": shown.Shown, "passphrase": "something else"}, nil); code != "passphrase" {
		t.Errorf("another passphrase: %q", code)
	}
	var signed struct {
		Bundle string
		Kept   bool
	}
	if code := ask("/api/sign", map[string]string{"shown": shown.Shown, "passphrase": pass}, &signed); code != "" || !signed.Kept {
		t.Fatalf("%q %+v", code, signed)
	}
	l, err := membership.Open([]byte(signed.Bundle), []sigbundle.Signer{key.Public})
	if err != nil || len(l.Devices) != 1 || l.Devices[0].NodeID != "a" {
		t.Fatalf("%v %+v", err, l)
	}
	if code := ask("/api/sign", map[string]string{"shown": shown.Shown, "passphrase": pass}, nil); code != "shown_again" {
		t.Errorf("signed twice: %q", code)
	}
	// Against its own copy, only what changed is shown.
	if code := ask("/api/review", map[string]any{"list": list(signed.Bundle, device("a", "4"), device("b", "2"))}, &shown); code != "" || len(shown.Changes) != 2 ||
		shown.Changes[0].Kind != "changed" || shown.Changes[0].Was == nil || shown.Changes[0].Differs[0] != "public_key_hex" || shown.Changes[1].Kind != "new" {
		t.Errorf("%q %+v", code, shown)
	}
	if code := ask("/api/review", map[string]any{"list": map[string]string{"a": "b"}}, nil); code != "not_a_list" {
		t.Errorf("something else: %q", code)
	}
}

func TestAnotherSiteCannotUseThePage(t *testing.T) {
	page := &signPage{dir: t.TempDir(), now: time.Now}
	for name, change := range map[string]func(*http.Request){
		"a name that leads here":   func(r *http.Request) { r.Host = "evil.example:7643"; r.Header.Set("X-NeroNet-Sign", "1") },
		"a form of another site":   func(*http.Request) {},
		"the question before that": func(r *http.Request) { r.Method = http.MethodOptions },
	} {
		r := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:7643/api/key", strings.NewReader(`{"passphrase":"correct horse battery"}`))
		change(r)
		w := httptest.NewRecorder()
		page.ServeHTTP(w, r)
		if w.Code < 400 || w.Header().Get("Access-Control-Allow-Origin") != "" {
			t.Errorf("%s: %d", name, w.Code)
		}
	}
	if there, _ := os.ReadDir(page.dir); len(there) > 0 {
		t.Error("a key was made")
	}
}

func TestThePageHasBothLanguagesInFull(t *testing.T) {
	html := string(pageHTML)
	if strings.Contains(html, "/*shared") {
		t.Error("the shared parts are not in the page")
	}
	en, it, ok := strings.Cut(html[strings.Index(html, "\nen: {")+6:], "\nit: {")
	if !ok {
		t.Fatal("the texts are not where this test looks")
	}
	it, _, _ = strings.Cut(it, "\n};")
	quoted := regexp.MustCompile(`"(?:[^"\\]|\\.)*"`)
	en, it = quoted.ReplaceAllString(en, `""`), quoted.ReplaceAllString(it, `""`)
	names := regexp.MustCompile(`[\s{,](\w+): ?["\[{]`)
	for _, half := range [][2]string{{en, it}, {it, en}} {
		for _, m := range names.FindAllStringSubmatch(half[0], -1) {
			if !regexp.MustCompile(`[\s{,]` + m[1] + `: ?["\[{]`).MatchString(half[1]) {
				t.Errorf("%s is in one language only", m[1])
			}
		}
	}
	// Everything the program can say has words.
	for _, file := range []string{"page.go", "members.go"} {
		source, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range regexp.MustCompile(`Code: "(\w+)"|p\.note\("(\w+)"|\{"(\w+_wait)"`).FindAllStringSubmatch(string(source), -1) {
			if code := m[1] + m[2] + m[3]; !strings.Contains(en, code+":[") {
				t.Errorf("%s has no words", code)
			}
		}
	}
}
