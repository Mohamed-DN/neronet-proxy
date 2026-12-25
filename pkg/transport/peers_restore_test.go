package transport

import (
	"strings"
	"testing"

	"golang.zx2c4.com/wireguard/conn"
)

// The device keeps the endpoint it was given when a change to the peers fails and is taken back. That endpoint must
// still lead somewhere.
func TestAnEndpointGivenBeforeARestoreStillWorks(t *testing.T) {
	m := NewMux(Config{}, []string{UDP})
	udp := &fakeTransport{}
	m.open[UDP] = udp
	address, err := conn.NewStdNetBind().ParseEndpoint("198.51.100.7:51820")
	if err != nil {
		t.Fatal(err)
	}
	key := strings.Repeat("ab", 32)
	ps := &peerState{key: key, paths: []candidate{{tr: UDP, addr: address.DstToString(), ep: address}}}
	m.peers.byKey[key] = ps
	given := newPeerLevel(ps)

	before := m.SnapshotPeers([]string{key})
	m.RemovePeer(key)
	m.RestorePeers(before)
	if err := m.Send([][]byte{wirePacket(4, 64)}, given); err != nil || udp.count() != 1 {
		t.Fatalf("a packet to the endpoint the device holds: %v, %d sent", err, udp.count())
	}
}
