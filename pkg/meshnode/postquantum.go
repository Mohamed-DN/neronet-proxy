package meshnode

import (
	"fmt"
	"log"
	"slices"
	"strings"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
)

// Hybrid post-quantum handshakes between nodes (ADR 0050).
//
// The engine never does a classical handshake with a peer marked hybrid, so the only
// decision here is which peers are. By default the control plane makes it: a node
// says it can (HybridCapability), and the netmap marks a peer only when both ends said so. An
// operator who prefers no connection to a classical one sets "required", and from then on the
// document cannot weaken a node's handshake. Profile devices are stock WireGuard clients, classical with
// a static pre-shared key, and only the document says which entries they are. So a node that
// requires hybrid has them only when somebody other than the control plane vouches for them:
// its operator (Params.PostQuantumProfiles) or the owner's signed device list.

// HybridCapability is what a node tells the console when it can do hybrid handshakes.
const HybridCapability = "hybrid-kex-v1"

// PostQuantumMode is the operator's choice, SOVEREIGN_POST_QUANTUM.
type PostQuantumMode string

const (
	// PostQuantumPreferred uses hybrid handshakes with every peer that can.
	PostQuantumPreferred PostQuantumMode = "preferred"
	// PostQuantumRequired uses hybrid handshakes with every node, and so has no tunnel at all
	// with a node that cannot.
	PostQuantumRequired PostQuantumMode = "required"
	// PostQuantumOff announces nothing and ignores the netmap's flag.
	PostQuantumOff PostQuantumMode = "off"
)

// ParsePostQuantumMode reads the setting. An unknown value is an error: a typo in "required"
// must not start a node that accepts classical peers.
func ParsePostQuantumMode(s string) (PostQuantumMode, error) {
	switch m := PostQuantumMode(strings.ToLower(strings.TrimSpace(s))); m {
	case "":
		return PostQuantumPreferred, nil
	case PostQuantumPreferred, PostQuantumRequired, PostQuantumOff:
		return m, nil
	}
	return "", fmt.Errorf("post-quantum mode %q: want preferred, required or off", s)
}

// checkMethods refuses a combination that cannot keep the promise of "required": VLESS +
// REALITY protects its devices with a classical key exchange only and has no pre-shared key to
// add to it. WireGuard and AmneziaWG profile devices always have one, so they may stay.
//
// The method is on when its port is announced and also when only the terminator's settings are
// there: the node then serves its devices without telling the console.
func (m PostQuantumMode) checkMethods(p Params) error {
	if m != PostQuantumRequired {
		return nil
	}
	if p.VLESSPort != 0 || (p.VLESSSocksListen != "" && p.VLESSSocksAddr != "" && p.XrayConfig != "") {
		return fmt.Errorf("post-quantum mode %q cannot be kept with VLESS + REALITY on: its key exchange is classical", m)
	}
	return nil
}

// requireHybridControl holds the console to the promise of "required" as well: its netmap carries
// the pre-shared keys. A console on this machine may be plain http, one elsewhere may not, not
// even in a laboratory that allows it otherwise.
func requireHybridControl(client *control.Client, url string) error {
	if err := control.CheckURL(url); err != nil {
		return fmt.Errorf("post-quantum mode %q: %w", PostQuantumRequired, err)
	}
	log.Printf("[SOVEREIGN-NODE] The console and the relays must agree on TLS 1.3 with ML-KEM (post-quantum mode %q)", PostQuantumRequired)
	return client.RequireHybridTLS()
}

func withHybrid(c control.CapabilityDesc, mode PostQuantumMode) control.CapabilityDesc {
	if mode == PostQuantumOff {
		return c
	}
	c.Capabilities = append(slices.Clone(c.Capabilities), HybridCapability)
	return c
}

// apply settles the kind of handshake of every peer. Profile devices are stock WireGuard
// clients and stay as they are: their protection is the static pre-shared key.
func (m PostQuantumMode) apply(peers []dataplane.Peer) []dataplane.Peer {
	out := slices.Clone(peers)
	for i := range out {
		p := &out[i]
		switch {
		case p.Profile || p.AWG:
			p.Hybrid = false
		case m == PostQuantumRequired:
			p.Hybrid = true
		case m == PostQuantumOff:
			p.Hybrid = false
		}
	}
	return out
}

// settleHandshakes decides the handshake of every peer about to be handed to the device, and takes out
// the ones "required" leaves no room for.
func (m *netmapManager) settleHandshakes(peers []dataplane.Peer, dropped []string) ([]dataplane.Peer, []string) {
	if m.postQuantum == PostQuantumRequired && !m.pqProfiles && !m.membership.vouches() {
		kept := make([]dataplane.Peer, 0, len(peers))
		refused := 0
		for _, p := range peers {
			if p.Profile || p.AWG {
				refused++
				continue
			}
			kept = append(kept, p)
		}
		if refused > 0 {
			peers = kept
			dropped = append(slices.Clone(dropped), fmt.Sprintf("%d profile device(s) refused: post-quantum mode %q without SOVEREIGN_POST_QUANTUM_PROFILES", refused, PostQuantumRequired))
		}
	}
	return m.postQuantum.apply(peers), dropped
}

// sessionLifetime is how long WireGuard keeps using a session's keys.
const sessionLifetime = 180 * time.Second

// tunnelSessions counts the device's live sessions by the handshake they came from. ok is false
// while there is no data plane to ask.
func (h *netmapHolder) tunnelSessions() (hybrid, classical int, ok bool) {
	m := h.get()
	if m == nil || m.dev == nil {
		return 0, 0, false
	}
	peers, err := m.dev.Peers()
	if err != nil {
		return 0, 0, false
	}
	hybrid, classical = countSessions(peers, time.Now())
	return hybrid, classical, true
}

func countSessions(peers []dataplane.PeerStatus, now time.Time) (hybrid, classical int) {
	for _, p := range peers {
		switch {
		case p.LastHandshake.IsZero() || now.Sub(p.LastHandshake) >= sessionLifetime:
		case p.HybridSession:
			hybrid++
		default:
			classical++
		}
	}
	return hybrid, classical
}

// handshakeNote says, for the log, how many of the nodes will use a hybrid handshake, and how many
// peers are profile devices, which never do.
func handshakeNote(peers []dataplane.Peer) string {
	nodes, hybrid, profiles := 0, 0, 0
	for _, p := range peers {
		if p.Profile || p.AWG {
			profiles++
			continue
		}
		nodes++
		if p.Hybrid {
			hybrid++
		}
	}
	note := fmt.Sprintf("hybrid handshake with %d of %d node(s)", hybrid, nodes)
	if profiles > 0 {
		note += fmt.Sprintf(", %d profile device(s) with a pre-shared key", profiles)
	}
	return note
}
