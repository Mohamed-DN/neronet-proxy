package meshnode

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/sovereign/proxy/v4/internal/powercut"
)

func TestIdentityAndNetmapSurviveAPowerCut(t *testing.T) {
	disk := powercut.New(t)
	path := filepath.Join(disk.Dir, "node_identity.key")
	made, err := loadOrCreateIdentity(path)
	if err != nil {
		t.Fatal(err)
	}
	netmap := filepath.Join(disk.Dir, netmapFileName)
	if err := writeFileWhole(netmap, []byte("netmap")); err != nil {
		t.Fatal(err)
	}
	disk.CutNow()
	if again, err := loadOrCreateIdentity(path); err != nil || again.PrivateKey != made.PrivateKey {
		t.Fatalf("after the cut: another identity or none: %v", err)
	}
	if got, err := os.ReadFile(netmap); err != nil || string(got) != "netmap" {
		t.Fatalf("after the cut: %q, %v", got, err)
	}
	// The key that is about to replace it: the control plane hears of it only once it is kept.
	next, err := loadOrCreateIdentity(path + nextIdentitySuffix)
	if err != nil {
		t.Fatal(err)
	}
	disk.CutNow()
	if err := (&identityRotator{path: path, replaced: func() {}}).promote(); err != nil {
		t.Fatal(err)
	}
	disk.CutNow()
	if now, err := readIdentity(path); err != nil || now.PrivateKey != next.PrivateKey {
		t.Fatalf("after the cut the replaced key is back: %v", err)
	}
}
