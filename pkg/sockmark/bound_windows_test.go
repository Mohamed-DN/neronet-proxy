//go:build windows

package sockmark

import (
	"net"
	"testing"

	"golang.zx2c4.com/wireguard/conn"
)

// TestTheWindowsBindCanBeTiedToAnInterface checks that the bind the node uses implements BindSocketToInterface and
// accepts an interface of this machine, and lets go of it again.
func TestTheWindowsBindCanBeTiedToAnInterface(t *testing.T) {
	b := conn.NewDefaultBind()
	if _, _, err := b.Open(0); err != nil {
		t.Skipf("the bind does not open here: %v", err)
	}
	defer b.Close()
	ifs, err := net.Interfaces()
	if err != nil || len(ifs) == 0 {
		t.Skip("no interface")
	}
	if _, ok := b.(bindable); !ok {
		t.Fatal("the default bind of this platform cannot be tied to an interface")
	}
	idx := uint32(ifs[0].Index)
	for _, i := range ifs {
		if i.Flags&net.FlagUp != 0 && i.Flags&net.FlagLoopback == 0 {
			idx = uint32(i.Index)
			break
		}
	}
	if err := bindOne(b, idx); err != nil {
		t.Fatalf("tying the bind to interface %d: %v", idx, err)
	}
	if err := bindOne(b, 0); err != nil {
		t.Fatalf("untying: %v", err)
	}
}
