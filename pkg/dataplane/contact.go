package dataplane

import (
	"fmt"
	"strings"
	"time"

	"github.com/tailscale/wireguard-go/device"

	"github.com/sovereign/proxy/v4/pkg/transport"
)

// contactTimes are when a peer is spoken to after its paths, or this node's network, have changed. Between two routers
// the first packet of each side only opens its own router, and the two sides do not start at the same moment, so it
// takes a few.
var contactTimes = []time.Duration{0, 1500 * time.Millisecond, 4 * time.Second, 8 * time.Second}

// contact sends the peers an empty packet a few times, over whatever paths the Mux wants tried. Without it a tunnel with
// nothing to carry would find a new path at its next keepalive, up to 25 s later.
func (d *Device) contact(keys []string) {
	start := time.Now()
	for _, at := range contactTimes {
		time.Sleep(time.Until(start.Add(at)))
		d.mu.Lock()
		closed := d.closed
		d.mu.Unlock()
		if closed {
			return
		}
		for _, key := range keys {
			raw, err := decodeKey(key)
			if err != nil {
				continue
			}
			if peer := d.wg.LookupPeer(device.NoisePublicKey(raw)); peer != nil {
				peer.SendKeepalive()
			}
		}
	}
}

// NetworkChanged tells the tunnel that this node is on another network, or has been asleep: every path is tried again at
// once instead of when the old one is given up.
func (d *Device) NetworkChanged() {
	if d.mux == nil {
		return
	}
	d.mux.NetworkChanged()

	d.setMu.Lock()
	var b strings.Builder
	keys := make([]string, 0, len(d.peerKeys))
	for key := range d.peerKeys {
		if len(d.mux.PeerPaths(key)) == 0 {
			continue // a profile device: the gateway cannot speak first
		}
		// The endpoint in use remembers which local address it was reached from, and that address may be gone.
		fmt.Fprintf(&b, "public_key=%s\nupdate_only=true\nendpoint=%s\n", key, transport.PeerEndpoint(key))
		keys = append(keys, key)
	}
	if b.Len() > 0 {
		if err := d.applyUAPI(b.String()); err != nil && d.logf != nil {
			d.logf("[SOVEREIGN-NODE] After a change of network: %v", err)
		}
	}
	d.setMu.Unlock()
	d.contact(keys)
}
