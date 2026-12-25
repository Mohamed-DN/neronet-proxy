package desk

import (
	"path/filepath"
	"testing"

	"github.com/sovereign/proxy/v4/internal/powercut"
)

func TestOwnersSurviveAPowerCut(t *testing.T) {
	disk := powercut.New(t)
	o := &owners{path: filepath.Join(disk.Dir, "owner-devices.json")}
	c := Caller{Person: "usr-1", Key: "key-1"}
	if err := o.remember(c); err != nil {
		t.Fatal(err)
	}
	disk.Cut()
	if known, err := o.knows(c); err != nil || !known {
		t.Fatalf("after the cut: %v, %v", known, err)
	}
}
