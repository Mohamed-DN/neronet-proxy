package dataplane

import (
	"encoding/hex"
	"fmt"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/crypto"
	"github.com/sovereign/proxy/v4/pkg/transport"
)

// The app hands the node its peers again right after it starts, to change how they may be reached, which is also when
// the first handshake completes. The address that handshake proved must survive it: nothing else arrives for seconds.
func TestPeersSetDuringAHandshakeKeepTheAddressItProved(t *testing.T) {
	newNode := func(ip string) (*Device, string) {
		keys, err := crypto.GenerateKeypair()
		if err != nil {
			t.Fatal(err)
		}
		dev, err := New(Config{Mode: ModeNetstack, PrivateKey: keys.PrivateKey, Addresses: []netip.Prefix{netip.MustParsePrefix(ip)},
			TransportMux: transport.NewMux(transport.Config{PrivateKey: keys.PrivateKey}, []string{transport.UDP})})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = dev.Close() })
		return dev, hex.EncodeToString(keys.PublicKey[:])
	}
	for range 40 {
		a, aKey := newNode("100.64.0.1/10")
		b, bKey := newNode("100.64.0.2/10")
		port, err := b.ListenPort()
		if err != nil {
			t.Fatal(err)
		}
		if err := b.SetPeers([]Peer{{PublicKey: aKey, AllowedIPs: []netip.Prefix{prefix32("100.64.0.1")}}}); err != nil {
			t.Fatal(err)
		}
		peers := []Peer{{PublicKey: bKey, AllowedIPs: []netip.Prefix{prefix32("100.64.0.2")}, PersistentKeepalive: 25,
			Paths: []transport.PathSpec{{Transport: transport.UDP, Address: fmt.Sprintf("127.0.0.1:%d", port)}}}}
		var status PathStatus
		for deadline := time.Now().Add(5 * time.Second); status.LastHandshake.IsZero(); {
			if err := a.SetPeers(peers); err != nil {
				t.Fatal(err)
			}
			if s := a.SampleAuthenticatedPaths(); len(s) == 1 {
				status = s[0]
			}
			if time.Now().After(deadline) {
				t.Fatal("no handshake")
			}
		}
		for deadline := time.Now().Add(time.Second); status.ObservedAt.IsZero() && time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
			status = a.SampleAuthenticatedPaths()[0]
		}
		if status.ObservedAt.IsZero() || !strings.HasPrefix(status.Endpoint, "udp://") {
			t.Fatalf("a second after the handshake the peer is at %q, proved at %v", status.Endpoint, status.ObservedAt)
		}
	}
}
