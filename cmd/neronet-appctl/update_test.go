package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/release"
	"github.com/sovereign/proxy/v4/pkg/sigbundle"
)

func TestUpdateSaysWhatIsNewAndDownloadsIt(t *testing.T) {
	key, err := sigbundle.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	built := filepath.Join(t.TempDir(), "neronet_4.1.0.deb")
	if err := os.WriteFile(built, []byte("package"), 0o600); err != nil {
		t.Fatal(err)
	}
	list, err := release.Sign(key, "v4.1.0", strings.Repeat("a", 40), time.Now(), []string{built})
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, release.ManifestName) {
			_, _ = w.Write(list)
			return
		}
		_, _ = w.Write([]byte("package"))
	}))
	defer srv.Close()
	from := release.Source{Page: srv.URL, Client: srv.Client(), Trusted: []sigbundle.Signer{key.Signer("owner")}}
	dir := t.TempDir()
	for _, c := range []struct {
		args []string
		want string
	}{
		{[]string{"-installed", "v4.1.0"}, "up to date: v4.1.0"},
		{[]string{"-installed", "v4.0.0"}, "available: v4.1.0"},
		{[]string{"-installed", "v4.0.0", "-file", "neronet_{version}.deb", "-dir", dir}, "genuine: " + filepath.Join(dir, "neronet_4.1.0.deb") + " of NeroNet v4.1.0"},
	} {
		if said, err := update(t.Context(), from, c.args); err != nil || said != c.want {
			t.Errorf("%v: %q, %v", c.args, said, err)
		}
	}
	if _, err := update(t.Context(), from, nil); err == nil {
		t.Error("no installed version was accepted")
	}
}
