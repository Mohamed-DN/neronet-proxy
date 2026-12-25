package drop

import (
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"github.com/sovereign/proxy/v4/internal/powercut"
)

func TestAcceptedFileSurvivesAPowerCut(t *testing.T) {
	disk := powercut.New(t)
	f := newFixture(t, func(c *Config) { c.Dir = disk.Dir })
	id := newID(t)
	if code := f.put(id, []byte("ciphertext"), nil); code != http.StatusCreated {
		t.Fatal(code)
	}
	disk.Cut()
	resp, body := f.do(http.MethodGet, id, f.ticket(OpGet, id, 0, nil), nil)
	if resp.StatusCode != http.StatusOK || string(body) != "ciphertext" {
		t.Fatalf("after the cut a file that was accepted is gone: %s", resp.Status)
	}
}

// The power went while a file was arriving: it can be sent again at once.
func TestInterruptedUploadCanBeRepeated(t *testing.T) {
	f := newFixture(t, nil)
	id := newID(t)
	if err := os.WriteFile(filepath.Join(f.dir, id+partSuffix), []byte("ciph"), 0o600); err != nil {
		t.Fatal(err)
	}
	again, err := NewServer(f.srv.cfg)
	if err != nil {
		t.Fatal(err)
	}
	f.http.Config.Handler = again
	if code := f.put(id, []byte("ciphertext"), nil); code != http.StatusCreated {
		t.Fatalf("sent again after the cut: %d", code)
	}
}
