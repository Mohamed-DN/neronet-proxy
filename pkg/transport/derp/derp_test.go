package derp

import (
	"testing"

	"golang.zx2c4.com/wireguard/conn"
)

// An error from receive makes the engine pause, so a packet it cannot take must not cause one.
func TestAPacketThatDoesNotFitIsSkipped(t *testing.T) {
	b := &bind{packets: make(chan received, 4), closed: make(chan struct{})}
	from := &endpoint{relay: "r"}
	for _, size := range []int{2000, 100, 65536, 200} {
		b.packets <- received{from, make([]byte, size)}
	}
	packets := [][]byte{make([]byte, 1500), make([]byte, 1500), make([]byte, 1500), make([]byte, 1500)}
	sizes, from4 := make([]int, 4), make([]conn.Endpoint, 4)
	n, err := b.receive(packets, sizes, from4)
	if err != nil || n != 2 || sizes[0] != 100 || sizes[1] != 200 {
		t.Fatalf("%d packets, sizes %v, %v", n, sizes, err)
	}
}
