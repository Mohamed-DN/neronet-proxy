package durable

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/sovereign/proxy/v4/internal/powercut"
)

func TestPowerCutKeepsWhatWasWritten(t *testing.T) {
	disk := powercut.New(t)
	path := filepath.Join(disk.Dir, "key")
	for _, content := range []string{"first", "second"} {
		for _, cut := range []func(){disk.Cut, disk.CutNow} {
			if err := Write(path, []byte(content), 0o640); err != nil {
				t.Fatal(err)
			}
			cut()
			got, err := os.ReadFile(path)
			if err != nil || string(got) != content {
				t.Fatalf("after the cut: %q, %v; want %q", got, err, content)
			}
			if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0o640 {
				t.Fatalf("mode %v, %v", info.Mode(), err)
			}
		}
	}
	if left, _ := filepath.Glob(filepath.Join(disk.Dir, ".new-*")); len(left) > 0 {
		t.Fatalf("left behind: %v", left)
	}
}

// Shows that the disk of these tests does lose what was not synced.
func TestPowerCutLosesWhatWasNotSynced(t *testing.T) {
	disk := powercut.New(t)
	path := filepath.Join(disk.Dir, "key")
	if err := os.WriteFile(path, []byte("content"), 0o600); err != nil {
		t.Fatal(err)
	}
	disk.Cut()
	if got, err := os.ReadFile(path); err != nil || len(got) != 0 {
		t.Fatalf("%q, %v: the disk kept it", got, err)
	}
}
