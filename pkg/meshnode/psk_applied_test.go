package meshnode

import (
	"io"
	"sync"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/crypto/pskepoch"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
)

type recordingPSK struct {
	mu   sync.Mutex
	keys map[string]int
}

func (r *recordingPSK) UpdatePeerPSK(peer, _ string, _ ...string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.keys[peer]++
	return nil
}

// D24: the rotation is told about the peers the device actually has, not every key the
// document listed. A revoked peer is in the document until the control plane stops
// sending it, but it is not on the device, and a key for it is a key for nobody.
func TestPSKRotationOnlyGetsPeersAppliedToTheDevice(t *testing.T) {
	a := newOverlayNode(t, "100.64.0.41/10")
	b := newOverlayNode(t, "100.64.0.42/10")
	c := newOverlayNode(t, "100.64.0.43/10")
	m := managerFor(t, a)

	rec := &recordingPSK{keys: map[string]int{}}
	m.SetPSKManager(pskepoch.NewManager(rec, a.keys, time.Hour))

	netmap := netmapFor(3, a.addr, allowAllPolicy("a", a.addr, b.addr, c.addr), b.peerEntry("b"), c.peerEntry("c"))
	netmap.RevokedKeys = []string{c.keyHex()}
	if err := m.Apply(netmap, time.Now()); err != nil {
		t.Fatal(err)
	}

	rec.mu.Lock()
	defer rec.mu.Unlock()
	if rec.keys[b.keyHex()] == 0 {
		t.Fatalf("the applied peer got no PSK: %v", rec.keys)
	}
	if rec.keys[c.keyHex()] != 0 {
		t.Fatalf("a PSK was installed for the revoked peer, which the device does not have: %v", rec.keys)
	}
}

func TestRotatingPSKPeersSkipsProfileDevices(t *testing.T) {
	keys := rotatingPSKPeers([]dataplane.Peer{
		{PublicKey: meshKeyHex},
		{PublicKey: profileKeyHex, Profile: true},
	})
	if len(keys) != 1 || keys[0] != meshKeyHex {
		t.Fatalf("rotating peers = %v", keys)
	}
}

// The first handshake with a new peer starts while the device takes the peer. If the key came after it, the peer's
// answer could not be opened and the next try was 5 seconds later.
func TestTheFirstHandshakeUsesTheRotatingKey(t *testing.T) {
	a := newOverlayNode(t, "100.64.0.44/10")
	b := newOverlayNode(t, "100.64.0.45/10")
	policy := func(self *overlayNode, other *overlayNode) *control.NetmapResponse {
		entry := other.peerEntry("other")
		if self == b {
			entry.KeepaliveSeconds = 25 // b starts the handshake as soon as it has the peer
		}
		return netmapFor(1, self.addr, allowAllPolicy("n", self.addr, other.addr), entry)
	}
	for _, n := range []*overlayNode{a, b} {
		m := managerFor(t, n)
		m.SetPSKManager(pskepoch.NewManager(n.dev, n.keys, time.Hour))
		if n == b {
			// Longer than an answer takes: the state of a slow phone, every time.
			set := m.setPeers
			m.setPeers = func(peers []dataplane.Peer) error {
				err := set(peers)
				time.Sleep(200 * time.Millisecond)
				return err
			}
		}
		if err := m.Apply(policy(n, map[*overlayNode]*overlayNode{a: b, b: a}[n]), time.Now()); err != nil {
			t.Fatal(err)
		}
	}
	ln, err := a.dev.Listen("tcp", "100.64.0.44:7")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		c, err := ln.Accept()
		if err == nil {
			_, _ = io.CopyN(io.Discard, c, 1) // echoOnce's mode byte
			_, _ = io.Copy(c, c)
			_ = c.Close()
		}
	}()
	start := time.Now()
	if err := echoOnce(t, b, a.addr, 7, 15*time.Second); err != nil {
		t.Fatal(err)
	}
	if took := time.Since(start); took > 3*time.Second {
		t.Fatalf("the first answer took %v", took)
	}
}
