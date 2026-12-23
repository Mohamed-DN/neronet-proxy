package release

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/sigbundle"
)

func TestAnUpdateIsFetchedOnlyWhenEverythingIsRight(t *testing.T) {
	key, err := sigbundle.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	thief, _ := sigbundle.GenerateKey()
	genuine := bytes.Repeat([]byte("neronet"), 100_000)
	const name = "neronet-app_4.1.0_amd64.deb"
	built := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(built, genuine, 0o600); err != nil {
		t.Fatal(err)
	}
	signVersion := func(k *sigbundle.PrivateKey, version string) []byte {
		data, err := Sign(k, version, strings.Repeat("a", 40), time.Now(), []string{built})
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	signedBy := func(k *sigbundle.PrivateKey) []byte { return signVersion(k, "v4.1.0") }
	altered := bytes.Clone(genuine)
	altered[len(altered)-1]++

	for what, c := range map[string]struct {
		list, file []byte
		installed  string
		ask        string
		max        int64
		stand      bool // the server sends half the file and then nothing
		want       error
	}{
		"an update":             {signedBy(key), genuine, "v4.0.9", "neronet-app_{version}_amd64.deb", 1 << 20, false, nil},
		"the same version":      {signedBy(key), genuine, "v4.1.0", name, 1 << 20, false, ErrNotNewer},
		"an older release":      {signedBy(key), genuine, "v4.2.0", name, 1 << 20, false, ErrNotNewer},
		"signed by another":     {signedBy(thief), genuine, "v4.0.9", name, 1 << 20, false, sigbundle.ErrUntrusted},
		"for trying out":        {signVersion(key, "v9.0.0-test.1"), genuine, "v4.0.9", name, 1 << 20, false, ErrNotNewer},
		"no release":            {nil, genuine, "v4.0.9", name, 1 << 20, false, ErrNoRelease},
		"an altered file":       {signedBy(key), altered, "v4.0.9", name, 1 << 20, false, ErrFile},
		"a longer file":         {signedBy(key), append(bytes.Clone(genuine), 1), "v4.0.9", name, 1 << 20, false, ErrFile},
		"a shorter file":        {signedBy(key), genuine[:10], "v4.0.9", name, 1 << 20, false, ErrFile},
		"larger than allowed":   {signedBy(key), genuine, "v4.0.9", name, 1000, false, ErrTooLarge},
		"not for this system":   {signedBy(key), genuine, "v4.0.9", "other", 1 << 20, false, ErrNoFile},
		"a line that went dead": {signedBy(key), genuine, "v4.0.9", name, 1 << 20, true, ErrNoConnection},
	} {
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/releases/latest/download/" + ManifestName:
				if c.list != nil {
					_, _ = w.Write(c.list)
					return
				}
			case "/releases/download/v4.1.0/" + name:
				if c.stand {
					w.Header().Set("Content-Length", "700000")
					_, _ = w.Write(c.file[:len(c.file)/2])
					w.(http.Flusher).Flush()
					<-r.Context().Done()
					return
				}
				_, _ = w.Write(c.file)
				return
			}
			http.NotFound(w, r)
		}))
		dir := t.TempDir()
		var last int64
		s := Source{Page: srv.URL + "/releases", Client: srv.Client(), Trusted: []sigbundle.Signer{key.Signer("owner")}, stall: 300 * time.Millisecond}
		m, err := s.Newer(t.Context(), c.installed)
		path := ""
		if err == nil {
			path, err = s.Fetch(t.Context(), m, Download{Name: c.ask, Dir: dir, MaxBytes: c.max, Progress: func(done, _ int64) { last = done }})
		}
		srv.CloseClientConnections()
		srv.Close()
		if !errors.Is(err, c.want) || (c.want == nil) != (err == nil) {
			t.Errorf("%s: got %v, want %v", what, err, c.want)
		}
		left, _ := os.ReadDir(dir)
		if c.want != nil {
			if len(left) != 0 {
				t.Errorf("%s: left %v behind", what, left)
			}
			continue
		}
		if data, _ := os.ReadFile(path); filepath.Base(path) != name || !bytes.Equal(data, genuine) || last != int64(len(genuine)) || len(left) != 1 {
			t.Errorf("%s: %s, progress %d, %v", what, path, last, left)
		}
	}
}

func TestAnUpdateNeverUsesPlainHTTPAndStopsWhenAsked(t *testing.T) {
	key, _ := sigbundle.GenerateKey()
	plain := httptest.NewServer(http.NotFoundHandler())
	defer plain.Close()
	leads := httptest.NewTLSServer(http.RedirectHandler(plain.URL, http.StatusFound))
	defer leads.Close()
	s := Source{Page: plain.URL, Trusted: []sigbundle.Signer{key.Signer("owner")}}
	if _, err := s.Newer(t.Context(), "v1.0.0"); err == nil || errors.Is(err, ErrNoRelease) {
		t.Errorf("plain http: %v", err)
	}
	s.Page, s.Client = leads.URL, leads.Client()
	if _, err := s.Newer(t.Context(), "v1.0.0"); err == nil || errors.Is(err, ErrNoRelease) {
		t.Errorf("led to plain http: %v", err)
	}
	silent := httptest.NewTLSServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { <-r.Context().Done() }))
	defer silent.Close()
	quiet := Source{Page: silent.URL, Client: silent.Client(), Trusted: s.Trusted, stall: 200 * time.Millisecond}
	if _, err := quiet.Newer(t.Context(), "v1.0.0"); !errors.Is(err, ErrNoConnection) {
		t.Errorf("a server that never answers: %v", err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := s.Newer(ctx, "v1.0.0"); !errors.Is(err, context.Canceled) {
		t.Errorf("cancelled: %v", err)
	}
	if _, err := (Source{Trusted: []sigbundle.Signer{}}).Newer(t.Context(), "v1.0.0"); !errors.Is(err, ErrNoReleaseKey) {
		t.Errorf("no key: %v", err)
	}
}
