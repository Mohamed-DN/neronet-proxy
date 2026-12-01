//go:build darwin

package sockmark

import (
	"net"
	"testing"

	"golang.zx2c4.com/wireguard/conn"
)

// TestStdNetBindHasTheFieldsWeRead fails if a newer wireguard-go renames the two sockets of its bind, which bindOne
// reads by reflection: without it the WireGuard sockets of an exit would silently stay untied.
func TestStdNetBindHasTheFieldsWeRead(t *testing.T) {
	b := conn.NewDefaultBind()
	if _, _, err := b.Open(0); err != nil {
		t.Skipf("the bind does not open here: %v", err)
	}
	defer b.Close()
	lo, err := net.InterfaceByName("lo0")
	if err != nil {
		t.Skip(err)
	}
	// Tying a socket to the loopback interface is harmless, and proves the sockets were found.
	if err := bindOne(b, uint32(lo.Index)); err != nil {
		t.Fatalf("the bind's sockets could not be tied to an interface: %v", err)
	}
	if err := bindOne(b, 0); err != nil {
		t.Fatalf("untying: %v", err)
	}
}
