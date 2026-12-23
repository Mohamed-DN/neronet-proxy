//go:build linux

package keystore

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/google/go-tpm/tpm2/transport"
	"github.com/google/go-tpm/tpm2/transport/linuxudstpm"
)

// softTPM starts a software TPM 2.0 (swtpm) with its own seed: each one is a different
// chip. The test is skipped without swtpm, except where NERONET_REQUIRE_SWTPM says that a
// skip would hide a regression (CI).
func softTPM(t *testing.T) func() (transport.TPMCloser, error) {
	t.Helper()
	bin, err := exec.LookPath("swtpm")
	if err != nil {
		if os.Getenv("NERONET_REQUIRE_SWTPM") != "" {
			t.Fatal("swtpm is required here and is not installed")
		}
		t.Skip("swtpm is not installed")
	}
	// A unix socket path is limited to 108 bytes, so not t.TempDir().
	dir, err := os.MkdirTemp("/tmp", "nntpm")
	if err != nil {
		t.Fatal(err)
	}
	sock := filepath.Join(dir, "s")
	cmd := exec.Command(bin, "socket", "--tpm2", "--tpmstate", "dir="+dir,
		"--server", "type=unixio,path="+sock, "--ctrl", "type=unixio,path="+sock+".ctrl",
		"--flags", "not-need-init,startup-clear")
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait(); _ = os.RemoveAll(dir) })
	for i := 0; i < 100; i++ {
		if _, err := os.Stat(sock); err == nil {
			return func() (transport.TPMCloser, error) { return linuxudstpm.Open(sock) }
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("swtpm did not start: %s", out.String())
	return nil
}

func noTPM() (transport.TPMCloser, error) { return nil, errors.New("no TPM 2.0 device") }

func copyDir(t *testing.T, from string) string {
	t.Helper()
	to := t.TempDir()
	if err := os.CopyFS(to, os.DirFS(from)); err != nil {
		t.Fatal(err)
	}
	files, _ := filepath.Glob(filepath.Join(to, "*"))
	hidden, _ := filepath.Glob(filepath.Join(to, ".*"))
	for _, f := range append(files, hidden...) {
		_ = os.Chmod(f, 0o600)
	}
	return to
}

// What "sealed" has to mean: the whole state directory, copied to a machine with another
// chip or with none, does not open.
func TestTPMStoreDoesNotOpenOnAnotherMachine(t *testing.T) {
	here, elsewhere := softTPM(t), softTPM(t)
	dir := t.TempDir()
	ks, err := openTPMStore(dir, here)
	if err != nil {
		t.Fatal(err)
	}
	if ks.BackendType() != "linux_tpm2" {
		t.Fatalf("backend %q", ks.BackendType())
	}
	if err := ks.StoreKey("device", []byte("private")); err != nil {
		t.Fatal(err)
	}
	if again, err := openTPMStore(dir, here); err != nil {
		t.Fatalf("the same machine could not open its store: %v", err)
	} else if got, err := again.LoadKey("device"); err != nil || string(got) != "private" {
		t.Fatalf("got %q, %v", got, err)
	}
	if _, err := os.Stat(filepath.Join(dir, secretFileName)); !os.IsNotExist(err) {
		t.Fatal("the secret is also in a plain file")
	}

	stolen := copyDir(t, dir)
	if _, err := openTPMStore(stolen, elsewhere); err == nil {
		t.Fatal("the copied store opened with another TPM")
	}
	// Without the option too: a store sealed to a chip is never replaced by a new empty one.
	for name, chip := range map[string]func() (transport.TPMCloser, error){"another TPM": elsewhere, "no TPM": noTPM} {
		if _, err := openLinuxStore(stolen, false, chip); !errors.Is(err, ErrTPMUnavailable) {
			t.Fatalf("%s: want ErrTPMUnavailable, got %v", name, err)
		}
	}
	if _, err := os.Stat(filepath.Join(stolen, secretFileName)); !os.IsNotExist(err) {
		t.Fatal("a failed opening created a new plain secret")
	}
}

// A device that turns the option on keeps the keys it already has.
func TestTPMStoreTakesOverAnExistingFileStore(t *testing.T) {
	chip := softTPM(t)
	dir := t.TempDir()
	plain, err := NewFileKeyStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := plain.StoreKey("device", []byte("old")); err != nil {
		t.Fatal(err)
	}
	ks, err := openLinuxStore(dir, true, chip)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := ks.LoadKey("device"); err != nil || string(got) != "old" {
		t.Fatalf("got %q, %v", got, err)
	}
	if _, err := os.Stat(filepath.Join(dir, secretFileName)); !os.IsNotExist(err) {
		t.Fatal("the plain secret was left beside the sealed one")
	}
}

// Asking for the TPM on a machine without one is an error, not a file store with a better
// name; and it must not touch what is there.
func TestTPMOptionWithoutATPMFailsAndKeepsTheStore(t *testing.T) {
	dir := t.TempDir()
	plain, err := NewFileKeyStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := plain.StoreKey("device", []byte("old")); err != nil {
		t.Fatal(err)
	}
	if _, err := openLinuxStore(dir, true, noTPM); !errors.Is(err, ErrTPMUnavailable) {
		t.Fatalf("want ErrTPMUnavailable, got %v", err)
	}
	ks, err := openLinuxStore(dir, false, noTPM)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := ks.LoadKey("device"); err != nil || string(got) != "old" {
		t.Fatalf("got %q, %v", got, err)
	}
}

// Earlier versions kept a plain file store in tpm_sealed on any machine with a TPM device
// and called it linux_tpm2. Such a device must find its keys after the update, whether or
// not the TPM device can be opened that day, and must be told what it really has.
func TestStoreOfTheVersionsThatOnlyNamedTheTPMStillOpens(t *testing.T) {
	dir := t.TempDir()
	old, err := NewFileKeyStore(filepath.Join(dir, "tpm_sealed"))
	if err != nil {
		t.Fatal(err)
	}
	if err := old.StoreKey("device", []byte("old")); err != nil {
		t.Fatal(err)
	}
	ks, err := openLinuxStore(dir, false, noTPM)
	if err != nil {
		t.Fatal(err)
	}
	if ks.BackendType() != "secure_file_0600" {
		t.Fatalf("a file store reports %q", ks.BackendType())
	}
	if got, err := ks.LoadKey("device"); err != nil || string(got) != "old" {
		t.Fatalf("got %q, %v", got, err)
	}
	sealed, err := openLinuxStore(dir, true, softTPM(t))
	if err != nil {
		t.Fatal(err)
	}
	if got, err := sealed.LoadKey("device"); err != nil || string(got) != "old" {
		t.Fatalf("after sealing: got %q, %v", got, err)
	}
}

func TestADamagedSealedSecretIsRefused(t *testing.T) {
	chip := softTPM(t)
	dir := t.TempDir()
	if _, err := openTPMStore(dir, chip); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, sealedSecretFileName)
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data[:len(data)/2], 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := openTPMStore(dir, chip); err == nil {
		t.Fatal("a damaged sealed secret opened")
	}
}
