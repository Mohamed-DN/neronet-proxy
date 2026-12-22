package transport

import (
	"net/netip"
	"strings"
	"testing"

	"golang.zx2c4.com/wireguard/conn"
)

// TestReceiveGivesEachPacketItsOwnPeer reads packets of two peers and a stranger in one batch, and then takes an address
// away from its peer: what the Mux remembers about an address must never let a packet in that the paths do not allow.
func TestReceiveGivesEachPacketItsOwnPeer(t *testing.T) {
	withSpec(t)
	m := NewMux(Config{}, []string{UDP})
	const one, two, other = "192.0.2.1:1000", "192.0.2.2:1000", "192.0.2.3:1000"
	a, b := strings.Repeat("01", 32), strings.Repeat("02", 32)
	declare := func(key, addr string) {
		t.Helper()
		if err := m.SetPeerPaths(key, []PathSpec{{Transport: UDP, Address: addr}}); err != nil {
			t.Fatal(err)
		}
	}
	declare(a, one)
	declare(b, two)
	var from []string
	read := m.wrapReceive(UDP, func(p [][]byte, sizes []int, eps []conn.Endpoint) (int, error) {
		for i, s := range from {
			p[i][0], sizes[i] = 4, 32
			eps[i] = &conn.StdNetEndpoint{AddrPort: netip.MustParseAddrPort(s)}
		}
		return len(from), nil
	})
	expect := func(sources []string, want ...string) {
		t.Helper()
		from = sources
		bufs, sizes, eps := make([][]byte, 8), make([]int, 8), make([]conn.Endpoint, 8)
		for i := range bufs {
			bufs[i] = make([]byte, 64)
		}
		n, err := read(bufs, sizes, eps)
		if err != nil || n != len(want) {
			t.Fatal(n, err)
		}
		for i, key := range want {
			switch {
			case key == "":
				// WireGuard may still look at a stranger's packet (learned.go), but as nobody's.
				if sizes[i] != 0 && eps[i].(*endpoint).peer.Load() != nil {
					t.Errorf("packet %d from %s was taken for a peer's", i, sources[i])
				}
			case sizes[i] == 0:
				t.Errorf("packet %d from %s was dropped", i, sources[i])
			case eps[i].(*endpoint).peer.Load() != m.peerByKey(key) || eps[i].DstToString() != "udp://"+sources[i]:
				t.Errorf("packet %d from %s went to another peer or place", i, sources[i])
			}
		}
	}
	expect([]string{one, one, two, other, other, one}, a, a, b, "", "", a)
	// The address moves from one peer to the other.
	declare(a, other)
	declare(b, one)
	expect([]string{one, one, other, two}, b, b, a, "")
	m.RemovePeer(b)
	expect([]string{one, one, other}, "", "", a)
}
