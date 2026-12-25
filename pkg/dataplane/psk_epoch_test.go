package dataplane

import (
	"encoding/hex"
	"fmt"
	"strings"
	"testing"
	"time"
)

const (
	epochBefore = "aa"
	epochNow    = "bb"
	epochAfter  = "cc"
	epochFar    = "dd"
)

func epochKey(s string) string { return strings.Repeat(s, 32) }

// The two ends of a pair change their pre-shared key by the clock, never at the same instant, and a clock may be wrong.
// A tunnel that starts in between used to wait five seconds for its second handshake, or for as long as the clocks
// differed.
func TestTunnelsStartWhileTheKeyChanges(t *testing.T) {
	t.Parallel()
	for _, hybrid := range []bool{false, true} {
		for name, answering := range map[string]string{"behind": epochBefore, "level": epochNow, "ahead": epochAfter, "far": epochFar} {
			t.Run(fmt.Sprintf("hybrid %v, the answering end is %s", hybrid, name), func(t *testing.T) {
				t.Parallel()
				a, b, _ := tappedPair(t, hybrid, hybrid)
				key := func(n *testNode) string { return hex.EncodeToString(n.keys.PublicKey[:]) }
				if err := b.dev.UpdatePeerPSK(key(a), epochKey(answering)); err != nil {
					t.Fatal(err)
				}
				if err := a.dev.UpdatePeerPSK(key(b), epochKey(epochNow), epochKey(epochBefore), epochKey(epochAfter)); err != nil {
					t.Fatal(err)
				}
				start := time.Now()
				err := echoOnce(t, a.dev, "100.64.0.2:9999", 4*time.Second)
				if name == "far" {
					if err == nil {
						t.Fatal("a key two epochs away was taken")
					}
					return
				}
				if err != nil {
					t.Fatal(err)
				}
				t.Logf("up after %v", time.Since(start))
			})
		}
	}
}

// Whoever replaces a key means it: nothing that was accepted beside the old one stays.
func TestANewKeyDropsTheNeighbours(t *testing.T) {
	t.Parallel()
	for _, how := range []string{"update", "peer set"} {
		t.Run(how, func(t *testing.T) {
			t.Parallel()
			a, b, w := tappedPair(t, false, false)
			key := func(n *testNode) string { return hex.EncodeToString(n.keys.PublicKey[:]) }
			if err := b.dev.UpdatePeerPSK(key(a), epochKey(epochBefore)); err != nil {
				t.Fatal(err)
			}
			if err := a.dev.UpdatePeerPSK(key(b), epochKey(epochNow), epochKey(epochBefore)); err != nil {
				t.Fatal(err)
			}
			var err error
			if how == "update" {
				err = a.dev.UpdatePeerPSK(key(b), epochKey(epochAfter))
			} else {
				p := w.entry(b, false)
				p.PresharedKey = epochKey(epochAfter)
				err = a.dev.SetPeers([]Peer{p})
			}
			if err != nil {
				t.Fatal(err)
			}
			if err := echoOnce(t, a.dev, "100.64.0.2:9999", 3*time.Second); err == nil {
				t.Fatal("a neighbour of the key before is still taken")
			}
		})
	}
}
