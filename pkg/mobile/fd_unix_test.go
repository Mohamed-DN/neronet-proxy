//go:build linux

package mobile

import (
	"os"
	"runtime"
	"testing"

	"golang.org/x/sys/unix"
)

// A refused descriptor that is closed twice takes a file of somebody else's with it: the number is given out again.
func TestARefusedInterfaceIsClosedOnce(t *testing.T) {
	var p [2]int
	if err := unix.Pipe(p[:]); err != nil {
		t.Fatal(err)
	}
	defer unix.Close(p[1])
	if dev, err := deviceFromFD(p[0]); err == nil {
		_ = dev.Close()
		t.Fatal("a pipe was taken for an interface")
	}
	if _, err := unix.FcntlInt(uintptr(p[0]), unix.F_GETFD, 0); err == nil {
		t.Fatal("the refused descriptor is still open")
	}
	other, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	if err := unix.Dup3(int(other.Fd()), p[0], 0); err != nil && int(other.Fd()) != p[0] {
		t.Fatal(err)
	}
	for range 5 {
		runtime.GC()
		runtime.Gosched()
	}
	if _, err := unix.FcntlInt(uintptr(p[0]), unix.F_GETFD, 0); err != nil {
		t.Fatalf("the file that got the number next was closed: %v", err)
	}
	if int(other.Fd()) != p[0] {
		_ = unix.Close(p[0])
	}
}
