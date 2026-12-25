// Package powercut gives a test a disk that loses its power: what was written and not synced is gone, as on a machine
// that went dark. Killing a process does not show that, because the system still writes what the process left behind.
package powercut

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

const (
	extShutdown = 0x8004587D // EXT4_IOC_SHUTDOWN
	noLogFlush  = 2          // as if the power went: not even the journal is written out
)

// Disk is an empty ext4 disk. It needs root and loop devices; the test is skipped without them, unless
// NERONET_POWERCUT=required.
type Disk struct {
	Dir   string
	t     *testing.T
	image string
}

func New(t *testing.T) *Disk {
	t.Helper()
	base := t.TempDir()
	d := &Disk{Dir: filepath.Join(base, "disk"), t: t, image: filepath.Join(base, "image")}
	if err := os.Mkdir(d.Dir, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"truncate", "-s", "16M", d.image}, {"mkfs.ext4", "-q", d.image}, d.mount()} {
		if out, err := exec.Command(args[0], args[1:]...).CombinedOutput(); err != nil {
			if os.Getenv("NERONET_POWERCUT") == "required" {
				t.Fatalf("%v: %v: %s", args, err, out)
			}
			t.Skipf("no disk to cut the power of (%v: %v)", args, err)
		}
	}
	t.Cleanup(func() { _ = exec.Command("umount", d.Dir).Run() })
	return d
}

// ext4 hides some missing syncs, and other file systems do not (auto_da_alloc in ext4(5)).
func (d *Disk) mount() []string {
	return []string{"mount", "-o", "loop,noauto_da_alloc", d.image, d.Dir}
}

// Cut takes the power away and gives it back.
func (d *Disk) Cut() {
	d.t.Helper()
	// Another program syncs its own file just before: the names of all files are on the disk then, and not what is in
	// those that were not synced themselves.
	other, err := os.Create(filepath.Join(d.Dir, "other"))
	if err != nil {
		d.t.Fatal(err)
	}
	_, _ = other.WriteString("x")
	if err := other.Sync(); err != nil {
		d.t.Fatal(err)
	}
	_ = other.Close()
	d.CutNow()
}

// CutNow is Cut without that other program: also names that were not synced are gone.
func (d *Disk) CutNow() {
	d.t.Helper()
	dir, err := os.Open(d.Dir)
	if err != nil {
		d.t.Fatal(err)
	}
	err = unix.IoctlSetPointerInt(int(dir.Fd()), extShutdown, noLogFlush)
	_ = dir.Close()
	if err != nil {
		d.t.Fatal(err)
	}
	for _, args := range [][]string{{"umount", d.Dir}, d.mount()} {
		if out, err := exec.Command(args[0], args[1:]...).CombinedOutput(); err != nil {
			d.t.Fatalf("%v: %v: %s", args, err, out)
		}
	}
}
