// Package dataplane carries node traffic inside a WireGuard tunnel.
//
// The node has no data plane: the SOCKS5 and HTTP proxies dial targets directly and
// the overlay address the control plane assigns is configured nowhere. This package
// is the transport that decision D2 selects, wireguard-go, in the two modes the
// target architecture describes:
//
//   - ModeNetstack runs the whole IP stack in userspace (gVisor). It needs no
//     capabilities and no device node, which is what the staging containers (uid
//     10001) can have.
//   - ModeTUN uses a kernel TUN interface, for hosts and virtual machines where the
//     node holds CAP_NET_ADMIN and /dev/net/tun.
//
// The WireGuard static key is the node's existing X25519 identity key, so a peer's
// WireGuard public key is the public key the control plane already stores.
//
// Everything here is off unless a caller builds a Device, and the node only does
// that when -dataplane names a mode.
package dataplane

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"github.com/sovereign/proxy/v4/pkg/sockmark"
	"net"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/tailscale/wireguard-go/device"
	"golang.zx2c4.com/wireguard/tun"

	"github.com/sovereign/proxy/v4/pkg/dataplane/daita"
	"github.com/sovereign/proxy/v4/pkg/transport"
	_ "github.com/sovereign/proxy/v4/pkg/transport/derp"
	_ "github.com/sovereign/proxy/v4/pkg/transport/udp"
)

// Mode selects how the tunnel is attached to an IP stack.
type Mode string

const (
	// ModeOff means no data plane at all: the node behaves as it did before this
	// package existed.
	ModeOff Mode = "off"
	// ModeNetstack runs a userspace IP stack. No capabilities required.
	ModeNetstack Mode = "netstack"
	// ModeTUN uses a kernel TUN interface. Requires /dev/net/tun and CAP_NET_ADMIN.
	ModeTUN Mode = "tun"
)

// ParseMode converts a flag or environment value into a Mode.
func ParseMode(s string) (Mode, error) {
	switch Mode(strings.ToLower(strings.TrimSpace(s))) {
	case "", ModeOff:
		return ModeOff, nil
	case ModeNetstack:
		return ModeNetstack, nil
	case ModeTUN:
		return ModeTUN, nil
	default:
		return ModeOff, fmt.Errorf("unknown data plane mode %q: expected off, netstack or tun", s)
	}
}

// DefaultMTU leaves room for the WireGuard header inside a 1500 byte path.
const DefaultMTU = 1420

// DefaultListenPort is the UDP port a node binds when its configuration names none.
const DefaultListenPort = 51820

var (
	// ErrModeOff is returned by New when the configuration selects no data plane.
	ErrModeOff = errors.New("dataplane: mode is off")
	// ErrNoAddresses is returned when no overlay address was supplied. A device
	// without an address cannot receive anything, so this is a configuration
	// error rather than a degraded start.
	ErrNoAddresses = errors.New("dataplane: no overlay addresses configured")
	// ErrClosed is returned by operations on a closed Device.
	ErrClosed = errors.New("dataplane: device is closed")

	// ErrPingUnsupported is returned by Ping when the device cannot ping at all (kernel
	// TUN mode). It says nothing about the peer, so a caller must not record it as "no
	// reply".
	ErrPingUnsupported = errors.New("dataplane: ping is not available in this mode")
	// ErrUnknownPeer is returned when a pre-shared key is set for a peer the device
	// does not have.
	ErrUnknownPeer = errors.New("dataplane: no such peer")
)

// Config describes the local end of the tunnel.
type Config struct {
	Mode         Mode
	TransportMux *transport.Mux

	// PrivateKey is the node's X25519 identity private key.
	PrivateKey [32]byte

	// Addresses are the overlay addresses of this node, with the prefix length of
	// the overlay range (for example 100.64.0.4/10). ModeNetstack uses the address;
	// ModeTUN uses the whole prefix, so that the peers in the range route over the
	// interface.
	Addresses []netip.Prefix

	// ListenPort is the UDP port for WireGuard. Zero asks the kernel for an
	// ephemeral port, which only makes sense for a node nobody dials first;
	// ListenPort reports what was chosen.
	ListenPort uint16

	// MTU of the overlay interface. Zero selects DefaultMTU.
	MTU int

	// InterfaceName is used in ModeTUN only. Empty selects DefaultInterfaceName.
	InterfaceName string

	// ExternalTUN, in ModeTUN, is a device somebody else made and configured: on Android the VpnService makes the
	// interface (address, routes, DNS) and hands the node its file descriptor. The data plane then creates, names,
	// addresses and routes nothing, and does not wake its reader with a datagram of its own (a packet to the
	// device's own address never enters it). Closing the data plane closes the device.
	ExternalTUN tun.Device

	// Filter, when set, decides packet by packet what may leave and what may be
	// delivered. Nil means no enforcement, which is what the spike measurements
	// run with. Production wiring passes an ACL-backed filter; see ACLFilter.
	Filter PacketFilter

	// Verbose turns on wireguard-go's own logging. Handshake failures are
	// invisible without it.
	Verbose bool

	// Logf receives wireguard-go log lines. Nil discards them.
	Logf func(format string, args ...any)

	// DaitaMode selects the DAITA protection level: "off", "balanced", or "paranoid".
	DaitaMode string
}

func (c *Config) applyDefaults() {
	if c.MTU == 0 {
		c.MTU = DefaultMTU
	}
	if c.InterfaceName == "" {
		c.InterfaceName = DefaultInterfaceName
	}
}

// Peer is one reachable node in the overlay.
type Peer struct {
	Paths []transport.PathSpec `json:"paths,omitempty"`
	// PublicKey is the peer's X25519 identity public key, hex encoded, exactly as
	// the control plane stores it.
	PublicKey string `json:"public_key"`

	// Endpoint is the peer's UDP address (host:port). Empty means the peer is only
	// reachable once it has spoken first, or over a relay.
	Endpoint string `json:"endpoint"`

	// AllowedIPs are the overlay prefixes this peer may use as a source address and
	// that are routed to it.
	AllowedIPs []netip.Prefix `json:"allowed_ips"`

	// PersistentKeepalive in seconds. Zero disables it. A node behind NAT needs a
	// non-zero value for the mapping to survive.
	PersistentKeepalive uint16 `json:"persistent_keepalive,omitempty"`

	// PresharedKey is hex encoded and optional; empty leaves the device's as it is. A mesh peer brings the rotating key
	// of the moment, which pkg/crypto/pskepoch then renews through UpdatePeerPSK. A profile device on a
	// gateway (ADR 0029) carries its static PSK here, and the rotation leaves it alone.
	PresharedKey string `json:"preshared_key,omitempty"`

	// Profile marks a profile device on a gateway (ADR 0029): it has no paths, and the
	// transport mux answers it wherever its authenticated handshake came from.
	Profile bool `json:"profile,omitempty"`

	// AWG puts a profile device on the gateway's AmneziaWG device instead of the plain
	// WireGuard one (ADR 0036). A key is on one of the two, never both.
	AWG bool `json:"awg,omitempty"`

	// Hybrid makes the handshakes with this peer hybrid: X25519 and ML-KEM-768 together
	// (ADR 0050). A peer that has it set is refused a classical handshake, so a mismatch never
	// ends in a weaker session. A peer without it that asks for a hybrid one is answered in kind.
	Hybrid bool `json:"hybrid,omitempty"`
}

func (p Peer) validate() error {
	if _, err := decodeKey(p.PublicKey); err != nil {
		return fmt.Errorf("peer public key: %w", err)
	}
	if p.PresharedKey != "" {
		if _, err := decodeKey(p.PresharedKey); err != nil {
			return fmt.Errorf("peer %.8s preshared key: %w", p.PublicKey, err)
		}
	}
	if p.Hybrid && (p.Profile || p.AWG) {
		return fmt.Errorf("peer %.8s is a profile device: a stock WireGuard client has no hybrid handshake", p.PublicKey)
	}
	if len(p.AllowedIPs) == 0 {
		return fmt.Errorf("peer %.8s has no allowed IPs: it would never be selected for any packet", p.PublicKey)
	}
	if p.Endpoint != "" && p.Endpoint != transport.NoEndpoint && p.Endpoint != transport.PeerEndpoint(p.PublicKey) {
		if _, _, err := net.SplitHostPort(p.Endpoint); err != nil {
			return fmt.Errorf("peer %.8s endpoint %q: %w", p.PublicKey, p.Endpoint, err)
		}
	}
	return nil
}

func decodeKey(s string) ([32]byte, error) {
	var k [32]byte
	raw, err := hex.DecodeString(strings.TrimSpace(s))
	if err != nil {
		return k, fmt.Errorf("not hex: %w", err)
	}
	if len(raw) != 32 {
		return k, fmt.Errorf("is %d bytes, expected 32", len(raw))
	}
	copy(k[:], raw)
	return k, nil
}

// backend is the part of a Device that differs between the two modes.
type backend interface {
	tunDevice() tun.Device
	dialContext(ctx context.Context, network, address string) (net.Conn, error)
	listen(network, address string) (net.Listener, error)
	ping(ctx context.Context, dst netip.Addr) (time.Duration, error)
	// wake sends one UDP datagram from the local stack to dst, so a blocked read of
	// the backend returns (see filteredTUN.wake).
	wake(dst netip.AddrPort, payload []byte) error
	close() error
}

// Device is a running WireGuard tunnel with an IP stack attached.
//
// It is safe for concurrent use. Close is idempotent.
type Device struct {
	mux           *transport.Mux
	transportPort uint16
	authMu        sync.Mutex
	authPaths     map[string]PathStatus
	mode          Mode
	addresses     []netip.Prefix
	filter        *filteredTUN

	wg          *device.Device
	backing     backend
	daitaShaper *daita.Shaper
	mtu         int

	// privKey and logf are what the AmneziaWG device (awg.go) is built from: it runs
	// under the same identity key as the first device.
	privKey [32]byte
	logf    func(format string, args ...any)
	verbose bool
	// awg is the gateway's AmneziaWG device, nil until StartAWG. Guarded by setMu.
	awg *awgRuntime

	// virt is the gateway's virtual devices (virtdev.go), guarded by virtMu.
	virtMu sync.Mutex
	virt   map[string]*virtualDevice

	mu     sync.Mutex
	closed bool

	// setMu serialises SetPeers; peerKeys is the set the last one applied, so the
	// next can remove only the peers that are gone.
	setMu    sync.Mutex
	peerKeys map[string]struct{}
	// Advanced even when a peer is removed and re-added between observations.
	// WireGuard counters belong to a peer incarnation, not just its public key.
	counterEpoch uint64

	// ipcSet applies a UAPI request to the device. A field so a test can make the
	// device refuse a request; nil means wg.IpcSet.
	ipcSet func(string) error
}

// applyUAPI sends one UAPI request to the WireGuard device.
func (d *Device) applyUAPI(request string) error {
	if d.ipcSet != nil {
		return d.ipcSet(request)
	}
	return d.wg.IpcSet(request)
}

// New brings up a tunnel. The device has no peers until SetPeers is called, so it
// sends and receives nothing on return.
func New(cfg Config) (*Device, error) {
	if cfg.Mode == ModeOff {
		return nil, ErrModeOff
	}
	cfg.applyDefaults()

	if len(cfg.Addresses) == 0 {
		return nil, ErrNoAddresses
	}
	for _, a := range cfg.Addresses {
		if !a.Addr().IsValid() {
			return nil, fmt.Errorf("dataplane: invalid overlay address %q", a)
		}
	}

	var (
		back backend
		err  error
	)
	switch cfg.Mode {
	case ModeNetstack:
		back, err = newNetstackBackend(cfg)
	case ModeTUN:
		back, err = newTUNBackend(cfg)
	default:
		return nil, fmt.Errorf("dataplane: unsupported mode %q", cfg.Mode)
	}
	if err != nil {
		return nil, err
	}

	var shaper *daita.Shaper
	if cfg.DaitaMode != "" && cfg.DaitaMode != daita.ModeOff {
		var localVIP netip.Addr
		if len(cfg.Addresses) > 0 {
			localVIP = cfg.Addresses[0].Addr()
		}
		// A protection that was asked for and cannot be given stops the start; it is never dropped in silence.
		if shaper, err = daita.NewShaper(cfg.DaitaMode, cfg.MTU, localVIP, netip.Addr{}, nil); err != nil {
			_ = back.close()
			return nil, fmt.Errorf("dataplane: %w", err)
		}
	}

	filtered := newFilteredTUN(back.tunDevice(), cfg.Filter, shaper)
	for _, a := range cfg.Addresses {
		filtered.local = append(filtered.local, a.Addr().Unmap())
	}
	if dst, ok := wakeDestination(cfg.Mode, cfg.Addresses); ok && cfg.ExternalTUN == nil {
		if _, err := rand.Read(filtered.wakeToken[:]); err == nil {
			filtered.wakeDst = dst
			token := filtered.wakeToken
			filtered.wake = func() { _ = back.wake(dst, token[:]) }
		}
	}

	level := device.LogLevelError
	if cfg.Verbose {
		level = device.LogLevelVerbose
	}
	logger := newLogger(level, cfg.Logf)

	bind, listenPort, err := portedBind(cfg.ListenPort)
	if err != nil {
		_ = filtered.Close()
		return nil, err
	}
	if cfg.TransportMux != nil {
		bind = cfg.TransportMux
	}

	wgDev := device.NewDevice(newEngineTUN(filtered), newEngineBind(bind), logger)

	uapi := fmt.Sprintf("private_key=%s\nlisten_port=%d\n",
		hex.EncodeToString(cfg.PrivateKey[:]), listenPort)
	// The transport sockets carry the service's packet mark, when it has one (see pkg/sockmark): the kill
	// switch accepts that mark, so the tunnel's own packets are not blocked by it.
	if m := sockmark.Get(); m != 0 {
		uapi += fmt.Sprintf("fwmark=%d\n", m)
	}
	if err := wgDev.IpcSet(uapi); err != nil {
		wgDev.Close()
		_ = filtered.Close()
		return nil, fmt.Errorf("dataplane: configuring wireguard device: %w", err)
	}

	if err := wgDev.Up(); err != nil {
		wgDev.Close()
		_ = filtered.Close()
		return nil, fmt.Errorf("dataplane: bringing wireguard device up: %w", err)
	}

	return &Device{
		mux:           cfg.TransportMux,
		transportPort: listenPort,
		mode:          cfg.Mode,
		addresses:     append([]netip.Prefix(nil), cfg.Addresses...),
		filter:        filtered,
		wg:            wgDev,
		backing:       back,
		daitaShaper:   shaper,
		mtu:           cfg.MTU,
		privKey:       cfg.PrivateKey,
		logf:          cfg.Logf,
		verbose:       cfg.Verbose,
		counterEpoch:  1,
	}, nil
}

// Mode reports which backend is running.
func (d *Device) Mode() Mode { return d.mode }

// DaitaShaper returns the active DAITA traffic shaper, if enabled.
func (d *Device) DaitaShaper() *daita.Shaper { return d.daitaShaper }

// Addresses returns the overlay prefixes configured on the device.
func (d *Device) Addresses() []netip.Prefix {
	return append([]netip.Prefix(nil), d.addresses...)
}

// LocalAddr returns the first overlay address, which is the one a peer dials.
func (d *Device) LocalAddr() netip.Addr {
	if len(d.addresses) == 0 {
		return netip.Addr{}
	}
	return d.addresses[0].Addr()
}

// SetPeers makes the device's peer set the one given.
//
// The netmap is a complete document: a peer the control plane stopped sending is a
// peer this node must stop talking to, so every peer not in the new set is removed.
// A peer in both keeps its session and its pre-shared key; only its allowed IPs,
// endpoint and keepalive are rewritten. The previous version removed and re-created
// every peer on every netmap (replace_peers=true), which dropped every session in
// the fleet whenever any rule or node changed, and brought each peer back without
// the key pkg/crypto/pskepoch had installed, so the next handshake failed.
//
// The whole set is validated before anything is applied, so a malformed entry
// leaves the previous peers in place instead of tearing down the overlay halfway
// through.
func (d *Device) SetPeers(peers []Peer) error {
	d.setMu.Lock()
	defer d.setMu.Unlock()

	d.mu.Lock()
	closed := d.closed
	d.mu.Unlock()
	if closed {
		return ErrClosed
	}

	given := map[netip.Addr]bool{}
	for _, p := range peers {
		for _, prefix := range p.AllowedIPs {
			if prefix.IsSingleIP() {
				given[prefix.Addr().Unmap()] = true
			}
		}
	}

	peers, awgPeers, err := d.partitionAWG(peers)
	if err != nil {
		return err
	}

	seen := make(map[string]struct{}, len(peers))
	for i, p := range peers {
		if err := p.validate(); err != nil {
			return fmt.Errorf("dataplane: peer %d: %w", i, err)
		}
		key := strings.ToLower(strings.TrimSpace(p.PublicKey))
		if _, dup := seen[key]; dup {
			return fmt.Errorf("dataplane: peer %d: public key %.8s appears twice", i, key)
		}
		seen[key] = struct{}{}
		if d.mux != nil && !p.Profile {
			if err := d.mux.ValidatePeerPaths(p.PublicKey, p.Paths); err != nil {
				return err
			}
		}
		if p.Profile && len(p.Paths) > 0 {
			return fmt.Errorf("dataplane: peer %d: a profile device has no declared paths", i)
		}
	}

	for _, p := range awgPeers {
		if _, both := seen[strings.ToLower(strings.TrimSpace(p.PublicKey))]; both {
			return fmt.Errorf("dataplane: public key %.8s is on both the WireGuard and the AmneziaWG device", p.PublicKey)
		}
	}
	// The AmneziaWG device is changed first: its failure leaves the first device
	// untouched, and a key that moves from one device to the other is then on both for
	// the instant between the two applies, under the one policy table, never on neither.
	if err := d.applyAWGPeersLocked(awgPeers); err != nil {
		return err
	}

	var b strings.Builder
	current := map[string]string{}
	if d.mux != nil {
		// setMu is held: Peers would take it again and never return.
		states, err := d.peersLocked()
		if err != nil {
			return err
		}
		// An address WireGuard learned since the last sample is made known to the Mux first, which otherwise would not
		// recognise it below.
		d.samplePaths(states)
		for _, p := range states {
			current[p.PublicKey] = p.Endpoint
		}
	}
	// The mux is changed before the device is asked to, because the endpoint handed to
	// the device depends on the paths just declared. If anything after this point
	// fails, the device keeps its previous peers, so the mux is put back as it was or
	// the two disagree about who the peers are.
	applied := false
	if d.mux != nil {
		touched := make([]string, 0, len(d.peerKeys)+len(peers))
		for key := range d.peerKeys {
			touched = append(touched, key)
		}
		for _, p := range peers {
			touched = append(touched, p.PublicKey)
		}
		snapshot := d.mux.SnapshotPeers(touched)
		defer func() {
			if applied {
				return
			}
			d.mux.RestorePeers(snapshot)
			// A request that failed halfway may have removed a peer already. The next set would
			// not name it either, so its address would stay admitted for good.
			for _, key := range touched {
				if _, there := d.peerKeys[strings.ToLower(strings.TrimSpace(key))]; !there {
					d.mux.RemovePeer(key)
				}
			}
		}()
	}
	for key := range d.peerKeys {
		if _, stays := seen[key]; !stays {
			if d.mux != nil {
				d.mux.RemovePeer(key)
			}
			fmt.Fprintf(&b, "public_key=%s\nremove=true\n", key)
		}
	}
	var moved []string // peers with a new list of paths
	for _, p := range peers {
		if d.mux != nil {
			before := d.mux.PeerPaths(p.PublicKey)
			register := func() error { return d.mux.SetPeerPaths(p.PublicKey, p.Paths) }
			if p.Profile {
				register = func() error { return d.mux.SetProfilePeer(p.PublicKey) }
			}
			if err := register(); err != nil {
				return err
			}
			if !p.Profile && !slices.Equal(before, d.mux.PeerPaths(p.PublicKey)) {
				moved = append(moved, p.PublicKey)
			}
			if address := current[p.PublicKey]; d.mux.PeerAllows(p.PublicKey, address) {
				p.Endpoint = address
			} else if p.Profile {
				// Answered wherever its next handshake comes from; until then the Mux has
				// no address for it and a send has nowhere to go.
				p.Endpoint = transport.PeerEndpoint(p.PublicKey)
			} else if len(p.Paths) > 0 {
				p.Endpoint = transport.PeerEndpoint(p.PublicKey)
			} else {
				p.Endpoint = transport.NoEndpoint
			}
		}
		fmt.Fprintf(&b, "public_key=%s\n", strings.ToLower(strings.TrimSpace(p.PublicKey)))
		// First, so that a request that fails further down leaves no new peer without it. Written
		// every time: a peer whose flag was withdrawn must go back to classical, or neither side
		// would accept the other's handshake.
		fmt.Fprintf(&b, "hybrid=%t\n", p.Hybrid)
		fmt.Fprintf(&b, "replace_allowed_ips=true\n")
		for _, aip := range p.AllowedIPs {
			fmt.Fprintf(&b, "allowed_ip=%s\n", aip.String())
		}
		// Not written when it is what the device had: a handshake may complete while this runs, and writing the old
		// endpoint back would throw away the address it proved.
		if p.Endpoint != "" && p.Endpoint != current[strings.ToLower(strings.TrimSpace(p.PublicKey))] {
			fmt.Fprintf(&b, "endpoint=%s\n", p.Endpoint)
		}
		if p.PresharedKey != "" {
			fmt.Fprintf(&b, "preshared_key=%s\n", strings.ToLower(strings.TrimSpace(p.PresharedKey)))
		}
		fmt.Fprintf(&b, "persistent_keepalive_interval=%d\n", p.PersistentKeepalive)
	}

	changed := len(seen) != len(d.peerKeys)
	for key := range seen {
		if _, exists := d.peerKeys[key]; !exists {
			changed = true
		}
	}
	if changed {
		if d.counterEpoch == ^uint64(0) {
			return errors.New("dataplane: counter epoch exhausted")
		}
		// IpcSet may apply part of a failed request. Conservatively invalidate the
		// old counter baseline before it touches the device, including that case.
		d.counterEpoch++
	}
	if err := d.applyUAPI(b.String()); err != nil {
		// Part of the request may have been applied. Remember the peers the device has now: the
		// next set removes the ones it does not name, and no key is installed on one that is gone.
		if raw, getErr := d.wg.IpcGet(); getErr == nil {
			d.peerKeys = make(map[string]struct{})
			for _, p := range parsePeerStatus(raw) {
				d.peerKeys[p.PublicKey] = struct{}{}
			}
		}
		return fmt.Errorf("dataplane: applying %d peer(s): %w", len(peers), err)
	}
	d.peerKeys = seen
	d.filter.peers.Store(&given)
	applied = true
	if len(moved) > 0 {
		go d.contact(moved)
	}

	return nil
}

// UpdatePeerPSK installs or rotates the WireGuard pre-shared key for a specific peer. An answer to this
// device's handshake may also be made with one of the neighbours.
// It refuses a peer the device does not have (ErrUnknownPeer).
// This is called by the pre-shared key rotation (pkg/crypto/pskepoch) every rotation
// interval (2 minutes). It is classical; the post-quantum part of the key is in the
// handshake itself (Peer.Hybrid, ADR 0050).
func (d *Device) UpdatePeerPSK(peerPubHex string, pskHex string, neighbours ...string) error {
	d.mu.Lock()
	closed := d.closed
	d.mu.Unlock()
	if closed {
		return ErrClosed
	}

	pubKey := strings.ToLower(strings.TrimSpace(peerPubHex))
	pub, err := decodeKey(pubKey)
	if err != nil {
		return fmt.Errorf("dataplane: invalid peer public key: %w", err)
	}
	others := make([]device.NoisePresharedKey, len(neighbours))
	for i, n := range neighbours {
		raw, err := decodeKey(n)
		if err != nil {
			return fmt.Errorf("dataplane: invalid neighbouring preshared key: %w", err)
		}
		others[i] = device.NoisePresharedKey(raw)
	}

	psk := strings.ToLower(strings.TrimSpace(pskHex))
	if psk != "" {
		if _, err := decodeKey(psk); err != nil {
			return fmt.Errorf("dataplane: invalid preshared key: %w", err)
		}
	}

	// UAPI creates a peer it has not heard of, so a key for a peer the device does
	// not have (or just removed) would add a peer nobody configured. setMu keeps the
	// peer set from changing between this check and the write.
	d.setMu.Lock()
	defer d.setMu.Unlock()
	if _, present := d.peerKeys[pubKey]; !present {
		return fmt.Errorf("%w: %.8s", ErrUnknownPeer, pubKey)
	}

	// update_only: should the engine lack the peer all the same, nothing happens. The next peer
	// set brings it back, and the next rotation its key.
	uapi := fmt.Sprintf("public_key=%s\nupdate_only=true\npreshared_key=%s\n", pubKey, psk)
	if err := d.applyUAPI(uapi); err != nil {
		return fmt.Errorf("dataplane: updating peer %.8s PSK: %w", pubKey, err)
	}
	if len(others) > 0 {
		if peer := d.wg.LookupPeer(device.NoisePublicKey(pub)); peer != nil {
			peer.SetNeighbourPresharedKeys(others...)
		}
	}
	return nil
}

// DialContext opens a connection to an overlay address through the tunnel.
func (d *Device) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	d.mu.Lock()
	closed := d.closed
	d.mu.Unlock()
	if closed {
		return nil, ErrClosed
	}
	return d.backing.dialContext(ctx, network, address)
}

// Listen accepts connections addressed to this node's overlay address.
func (d *Device) Listen(network, address string) (net.Listener, error) {
	d.mu.Lock()
	closed := d.closed
	d.mu.Unlock()
	if closed {
		return nil, ErrClosed
	}
	return d.backing.listen(network, address)
}

// Ping sends one ICMP echo request through the tunnel and waits for the reply.
//
// It is only implemented in ModeNetstack: a kernel TUN interface is reachable by
// the host's own ping, so duplicating that here would add a privileged path for no
// benefit.
func (d *Device) Ping(ctx context.Context, dst netip.Addr) (time.Duration, error) {
	d.mu.Lock()
	closed := d.closed
	d.mu.Unlock()
	if closed {
		return 0, ErrClosed
	}
	return d.backing.ping(ctx, dst)
}

// Stats reports what the enforcement filter dropped.
func (d *Device) Stats() FilterStats {
	s := d.filter.stats()
	if r := d.filter.route.Load(); r != nil {
		s.add(r.awg.stats())
	}
	return s
}

// ListenPort reports the UDP port wireguard-go is actually bound to, which is not
// the configured one when the configuration asked for an ephemeral port.
func (d *Device) ListenPort() (uint16, error) {
	raw, err := d.wg.IpcGet()
	if err != nil {
		return 0, fmt.Errorf("dataplane: reading device state: %w", err)
	}
	for _, line := range strings.Split(raw, "\n") {
		if value, ok := strings.CutPrefix(strings.TrimSpace(line), "listen_port="); ok {
			port, convErr := strconv.ParseUint(value, 10, 16)
			if convErr != nil {
				return 0, fmt.Errorf("dataplane: device reported listen port %q: %w", value, convErr)
			}
			return uint16(port), nil
		}
	}
	return 0, errors.New("dataplane: device reported no listen port")
}

// PeerStatus is one line of the device's view of a peer.
type PeerStatus struct {
	PublicKey       string
	Endpoint        string
	LastHandshake   time.Time
	RxBytes         uint64
	TxBytes         uint64
	AllowedIPsCount int

	// Hybrid is the kind of handshake the peer is configured for (Peer.Hybrid).
	Hybrid bool
	// HybridSession is whether the handshake at LastHandshake was hybrid. It is what the engine
	// did, not what the peer is configured for, and like LastHandshake it is set only once the
	// other end has proved that it holds the same keys.
	HybridSession bool
}

// Peers reports what wireguard-go currently holds, which is the only honest source
// for "is the tunnel actually up": a configured peer that never handshook has a zero
// LastHandshake.
func (d *Device) Peers() ([]PeerStatus, error) {
	peers, _, err := d.CounterSnapshot()
	return peers, err
}

// CounterSnapshot reads counters and the peer-incarnation epoch under the same
// lock as SetPeers. A remove/re-add cannot silently reuse an earlier baseline.
func (d *Device) CounterSnapshot() ([]PeerStatus, uint64, error) {
	d.setMu.Lock()
	defer d.setMu.Unlock()
	d.mu.Lock()
	closed := d.closed
	d.mu.Unlock()
	if closed {
		return nil, 0, ErrClosed
	}

	peers, err := d.peersLocked()
	if err != nil {
		return nil, 0, err
	}
	return peers, d.counterEpoch, nil
}

// peersLocked reads the device's peers for a caller that already holds setMu.
func (d *Device) peersLocked() ([]PeerStatus, error) {
	raw, err := d.wg.IpcGet()
	if err != nil {
		return nil, fmt.Errorf("dataplane: reading device state: %w", err)
	}
	return append(parsePeerStatus(raw), parsePeerStatus(d.awgIpcGet())...), nil
}

func parsePeerStatus(raw string) []PeerStatus {
	var (
		out     []PeerStatus
		current *PeerStatus
	)
	flush := func() {
		if current != nil {
			out = append(out, *current)
			current = nil
		}
	}
	for _, line := range strings.Split(raw, "\n") {
		key, value, ok := strings.Cut(strings.TrimSpace(line), "=")
		if !ok {
			continue
		}
		switch key {
		case "public_key":
			flush()
			current = &PeerStatus{PublicKey: value}
		case "endpoint":
			if current != nil {
				current.Endpoint = value
			}
		case "last_handshake_time_sec":
			if current != nil {
				var sec int64
				fmt.Sscanf(value, "%d", &sec)
				if sec > 0 {
					current.LastHandshake = time.Unix(sec, 0)
				}
			}
		case "hybrid":
			if current != nil {
				current.Hybrid = value == "true"
			}
		case "last_handshake_hybrid":
			if current != nil {
				current.HybridSession = value == "true"
			}
		case "rx_bytes":
			if current != nil {
				fmt.Sscanf(value, "%d", &current.RxBytes)
			}
		case "tx_bytes":
			if current != nil {
				fmt.Sscanf(value, "%d", &current.TxBytes)
			}
		case "allowed_ip":
			if current != nil {
				current.AllowedIPsCount++
			}
		}
	}
	flush()
	return out
}

// Close tears the tunnel down. It is safe to call more than once.
func (d *Device) Close() error {
	d.mu.Lock()
	if d.closed {
		d.mu.Unlock()
		return nil
	}
	d.closed = true
	d.mu.Unlock()

	// wireguard-go closes the tun device it was given, which is the filtered
	// wrapper around the backend. Closing the backend again here is what makes the
	// second close happen, so it is not done.
	d.shutdownAWG()
	d.closeVirtual()
	d.wg.Close()
	return d.filter.Close()
}

// InjectRelayPacket delivers a raw WireGuard UDP datagram received over a DERP
// relay connection to the local WireGuard engine via loopback.
//
// The packet is an encrypted WireGuard datagram — the relay is fully opaque and
// never sees the plaintext. WireGuard will authenticate it exactly as if it had
// arrived from the peer's real UDP endpoint; a tampered or replayed datagram is
// silently dropped by WireGuard's normal replay protection.
//
// The injection is performed by sending the datagram to 127.0.0.1:<listenPort>,
// which is the socket the WireGuard engine is already bound to. This path uses
// no internal wireguard-go APIs and requires no modifications to the library.
func (d *Device) InjectRelayPacket(payload []byte) error {
	d.mu.Lock()
	closed := d.closed
	d.mu.Unlock()
	if closed {
		return ErrClosed
	}

	port, err := d.ListenPort()
	if err != nil {
		return fmt.Errorf("dataplane: inject relay: %w", err)
	}

	// Send via loopback: the WireGuard engine's UDP Bind picks this up
	// as an inbound WireGuard datagram from the loopback address.
	conn, err := net.Dial("udp4", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return fmt.Errorf("dataplane: inject relay dial: %w", err)
	}
	defer conn.Close()

	_, err = conn.Write(payload)
	return err
}

func newLogger(level int, logf func(format string, args ...any)) *device.Logger {
	if logf == nil {
		return device.NewLogger(device.LogLevelSilent, "")
	}
	l := &device.Logger{
		Verbosef: func(string, ...any) {},
		Errorf:   func(format string, args ...any) { logf("[dataplane] "+format, args...) },
	}
	if level >= device.LogLevelVerbose {
		l.Verbosef = func(format string, args ...any) { logf("[dataplane] "+format, args...) }
	}
	return l
}

// wakeDestination picks where the wake datagram goes: an address the local stack
// routes into the tunnel and no peer holds. In TUN mode that has to be inside the
// overlay prefix configured on the interface, the only route into it; the netstack
// routes everything into the tunnel. The address is the one below the broadcast of
// the first IPv4 prefix, which the sequential allocator reaches last, and the
// datagram also carries a random token, so a real node there would not be mistaken
// for it.
func wakeDestination(mode Mode, addrs []netip.Prefix) (netip.AddrPort, bool) {
	const discardPort = 9
	for _, p := range addrs {
		if !p.Addr().Is4() || p.Bits() > 30 {
			continue
		}
		last := p.Masked().Addr().As4()
		host := uint32(1)<<(32-p.Bits()) - 1
		v := uint32(last[0])<<24 | uint32(last[1])<<16 | uint32(last[2])<<8 | uint32(last[3])
		v = (v | host) - 1
		return netip.AddrPortFrom(netip.AddrFrom4([4]byte{byte(v >> 24), byte(v >> 16), byte(v >> 8), byte(v)}), discardPort), true
	}
	if mode == ModeNetstack {
		return netip.AddrPortFrom(netip.MustParseAddr("192.0.2.1"), discardPort), true
	}
	return netip.AddrPort{}, false
}

// partitionAWG splits a peer list into the peers for the first device and the profile
// devices that are on the AmneziaWG one, and validates the latter: only a profile device
// can choose AmneziaWG, and its addresses are single hosts, which is what lets the relay
// route by destination.
func (d *Device) partitionAWG(peers []Peer) (plain, awg []Peer, err error) {
	for i, p := range peers {
		if !p.AWG {
			plain = append(plain, p)
			continue
		}
		if err := p.validate(); err != nil {
			return nil, nil, fmt.Errorf("dataplane: peer %d: %w", i, err)
		}
		if !p.Profile {
			return nil, nil, fmt.Errorf("dataplane: peer %d: only a profile device can use AmneziaWG", i)
		}
		if len(p.Paths) > 0 {
			return nil, nil, fmt.Errorf("dataplane: peer %d: a profile device has no declared paths", i)
		}
		for _, aip := range p.AllowedIPs {
			if !aip.IsSingleIP() {
				return nil, nil, fmt.Errorf("dataplane: peer %d: an AmneziaWG device holds single addresses, not %s", i, aip)
			}
		}
		awg = append(awg, p)
	}
	if len(awg) > 0 && d.awg == nil {
		return nil, nil, ErrAWGNotRunning
	}
	return plain, awg, nil
}
