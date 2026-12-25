package pskepoch

import (
	"context"
	"encoding/hex"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/crypto"
)

type mockPSKUpdater struct {
	mu      sync.Mutex
	updates map[string]string // peerPubHex -> pskHex
	beside  []string
}

func (m *mockPSKUpdater) UpdatePeerPSK(peerPubHex string, pskHex string, beside ...string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.beside = beside
	m.updates[peerPubHex] = pskHex
	return nil
}

func (m *mockPSKUpdater) getPSK(peerPubHex string) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.updates[peerPubHex]
}

func TestDeriveEpochPSK_Symmetry(t *testing.T) {
	aliceKP, err := crypto.GenerateKeypair()
	if err != nil {
		t.Fatalf("Alice keypair: %v", err)
	}
	bobKP, err := crypto.GenerateKeypair()
	if err != nil {
		t.Fatalf("Bob keypair: %v", err)
	}

	epoch := uint64(100)

	// Alice derives PSK for Bob
	pskAlice, err := DeriveEpochPSK(aliceKP.PrivateKey, bobKP.PublicKey, epoch)
	if err != nil {
		t.Fatalf("Alice derive: %v", err)
	}

	// Bob derives PSK for Alice
	pskBob, err := DeriveEpochPSK(bobKP.PrivateKey, aliceKP.PublicKey, epoch)
	if err != nil {
		t.Fatalf("Bob derive: %v", err)
	}

	if pskAlice != pskBob {
		t.Fatalf("Asymmetric PSK derivation! Alice: %x, Bob: %x", pskAlice, pskBob)
	}
}

func TestDeriveEpochPSK_EpochRotation(t *testing.T) {
	aliceKP, _ := crypto.GenerateKeypair()
	bobKP, _ := crypto.GenerateKeypair()

	pskEpoch1, err := DeriveEpochPSK(aliceKP.PrivateKey, bobKP.PublicKey, 1)
	if err != nil {
		t.Fatalf("Epoch 1 derive: %v", err)
	}

	pskEpoch2, err := DeriveEpochPSK(aliceKP.PrivateKey, bobKP.PublicKey, 2)
	if err != nil {
		t.Fatalf("Epoch 2 derive: %v", err)
	}

	if pskEpoch1 == pskEpoch2 {
		t.Fatal("PSK did not change between different epochs!")
	}
}

func TestManager_RotationLifecycle(t *testing.T) {
	aliceKP, _ := crypto.GenerateKeypair()
	bobKP, _ := crypto.GenerateKeypair()

	updater := &mockPSKUpdater{updates: make(map[string]string)}

	mgr := NewManager(updater, aliceKP, 100*time.Millisecond)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	mgr.Start(ctx)
	defer mgr.Stop()

	bobPubHex := hex.EncodeToString(bobKP.PublicKey[:])
	mgr.SetPeers([]string{bobPubHex})

	initialPSK := updater.getPSK(bobPubHex)
	if initialPSK == "" {
		t.Fatal("Initial PSK was not installed immediately upon SetPeers")
	}

	// Wait for at least one rotation interval
	time.Sleep(250 * time.Millisecond)

	rotatedPSK := updater.getPSK(bobPubHex)
	if rotatedPSK == "" {
		t.Fatal("Rotated PSK was empty")
	}
	if rotatedPSK == initialPSK {
		t.Fatal("PSK did not rotate after interval elapsed!")
	}
}

func TestTheEpochsBesideComeWithTheKey(t *testing.T) {
	alice, _ := crypto.GenerateKeypair()
	bob, _ := crypto.GenerateKeypair()
	updater := &mockPSKUpdater{updates: make(map[string]string)}
	mgr := NewManager(updater, alice, 0)
	pub := hex.EncodeToString(bob.PublicKey[:])
	mgr.SetPeers([]string{pub})

	at := func(epoch uint64) string {
		psk, err := DeriveEpochPSK(bob.PrivateKey, alice.PublicKey, epoch)
		if err != nil {
			t.Fatal(err)
		}
		return hex.EncodeToString(psk[:])
	}
	if got := updater.getPSK(pub); got != at(mgr.lastEpoch) {
		t.Fatal("the key is not that of the epoch")
	}
	if want := []string{at(mgr.lastEpoch - 1), at(mgr.lastEpoch + 1)}; !slices.Equal(updater.beside, want) {
		t.Fatalf("beside it came %d keys, not those of the epochs before and after", len(updater.beside))
	}
}
