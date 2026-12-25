//go:build linux

package meshnode

import (
	"net"
	"os"
	"strconv"
	"strings"
	"testing"
)

// The second port carries every phone that knows only that one, so its sockets need room like the engine's own.
func TestTheSecondPortAsksForRoom(t *testing.T) {
	raw, err := os.ReadFile("/proc/sys/net/core/rmem_max")
	if err != nil {
		t.Skip("the system does not say what it allows")
	}
	allowed, _ := strconv.Atoi(strings.TrimSpace(string(raw)))
	c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	roomyQueues(c)
	if got := granted(c); got < min(allowed, queueBytes) {
		t.Fatalf("the socket holds %d bytes, the system allows %d", got, allowed)
	}
}
