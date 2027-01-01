package dataplane

import (
	"net"
	"strings"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/transport"
)

// What WireGuard says about a peer decides over the copies of a handshake that wait for their turn on a later path: a
// completed handshake withdraws them, and data that arrived on the old session does not.
func TestOnlyACompletedHandshakeWithdrawsTheWaitingCopies(t *testing.T) {
	const wait = time.Second
	key := strings.Repeat("0a", 32)
	before := time.Now().Add(-2 * time.Minute)
	for _, c := range []struct {
		what  string
		after PeerStatus
		want  bool
	}{
		{"data on the old session", PeerStatus{LastHandshake: before, RxBytes: 2000}, true},
		{"a completed handshake", PeerStatus{LastHandshake: before.Add(2 * time.Minute), RxBytes: 2000}, false},
	} {
		t.Run(c.what, func(t *testing.T) {
			t.Parallel()
			mux := transport.NewMux(transport.Config{}, []string{transport.UDP}, transport.WithStagger(wait))
			if _, _, err := mux.Open(0); err != nil {
				t.Fatal(err)
			}
			defer func() { _ = mux.Close() }()
			var paths []transport.PathSpec
			var far [2]net.PacketConn
			for i := range far {
				l, err := net.ListenPacket("udp4", "127.0.0.1:0")
				if err != nil {
					t.Fatal(err)
				}
				defer func() { _ = l.Close() }()
				far[i], paths = l, append(paths, transport.PathSpec{Transport: transport.UDP, Address: l.LocalAddr().String()})
			}
			if err := mux.SetPeerPaths(key, paths); err != nil {
				t.Fatal(err)
			}
			arrives := func(l net.PacketConn, within time.Duration) bool {
				_ = l.SetReadDeadline(time.Now().Add(within))
				_, _, err := l.ReadFrom(make([]byte, 256))
				return err == nil
			}

			d := &Device{mux: mux}
			now := PeerStatus{PublicKey: key, Endpoint: "udp://" + paths[1].Address, LastHandshake: before, RxBytes: 1000}
			d.samplePaths([]PeerStatus{now})
			ep, err := mux.ParseEndpoint("peer://" + key)
			if err != nil {
				t.Fatal(err)
			}
			initiation := make([]byte, 148)
			initiation[0] = 1
			if err := mux.Send([][]byte{initiation}, ep); err != nil {
				t.Fatal(err)
			}
			if !arrives(far[0], 5*time.Second) {
				t.Fatal("the first path got nothing")
			}
			now.LastHandshake, now.RxBytes = c.after.LastHandshake, c.after.RxBytes
			d.samplePaths([]PeerStatus{now})
			within := 2 * wait
			if c.want {
				within = 10 * time.Second
			}
			if got := arrives(far[1], within); got != c.want {
				t.Fatalf("the later path got its copy: %v", got)
			}
		})
	}
}
