package serversetup

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/sovereign/proxy/v4/internal/powercut"
)

// The database is made with the password in .env right after it was written. If the file were gone then, new secrets
// would be made that open neither the database nor the backups.
func TestSecretsSurviveAPowerCut(t *testing.T) {
	disk := powercut.New(t)
	dir := filepath.Join(disk.Dir, "server")
	s := Settings{Reach: Home, Address: "192.168.1.10"}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := writeFiles(dir, s, Images{}, nil); err != nil {
		t.Fatal(err)
	}
	if err := (Record{Settings: s, Version: "v1.0.0"}).save(dir); err != nil {
		t.Fatal(err)
	}
	made, err := readEnv(dir)
	if err != nil {
		t.Fatal(err)
	}
	disk.CutNow()
	kept, err := readEnv(dir)
	if err != nil || kept["POSTGRES_PASSWORD"] != made["POSTGRES_PASSWORD"] {
		t.Fatalf("after the cut the secrets are others: %v, %d of %d", err, len(kept), len(made))
	}
	if rec, err := loadRecord(dir); err != nil || rec == nil {
		t.Fatalf("after the cut: %v, %v", rec, err)
	}
	if _, _, err := readPair(filepath.Join(dir, "certs", "ca.crt"), filepath.Join(dir, "certs", "ca.key")); err != nil {
		t.Fatalf("the authority of the server: %v", err)
	}
}
