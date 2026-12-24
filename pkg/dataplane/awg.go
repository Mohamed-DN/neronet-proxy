//go:build awg

package dataplane

import (
	"encoding/hex"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"sync"

	awgconn "github.com/amnezia-vpn/amneziawg-go/v3/conn"
	awgdevice "github.com/amnezia-vpn/amneziawg-go/v3/device"
	awgtun "github.com/amnezia-vpn/amneziawg-go/v3/tun"
)

// The gateway's second device (ADR 0036): amneziawg-go on its own UDP port, serving the
// profile devices an organisation put on AmneziaWG.
//
// One way in. What this device decrypts is handed to the first wrapper's Write, exactly as
// a packet the first device decrypted or a virtual device (virtdev.go) sent: mesh names, the
// exit, the forwarding table with the device's ACL and conntrack, decoys and the gateway's
// own stack are one code path on one set of objects, so nothing the gateway decides can
// differ by access method. The source address is already authenticated here: amneziawg-go
// drops a packet whose source is not in the peer's allowed addresses.
//
// Two ways out. The wrappers do not share the WireGuard peer table: a packet that passed
// has to be encrypted by the device that holds the destination peer. relayRoute is that
// switch: it queues a packet on this device's wrapper when the destination is one of its
// peers and on the first one's otherwise.
//
// A peer is on one device. SetPeers partitions the netmap's peers by Peer.AWG, refuses a
// key named on both, and removes a key from the device it left, so a profile device is
// never reachable over both with different rules (the rules are the same objects anyway).
//
// This device has no IP stack of its own. The answers of the gateway's stack leave through
// the first wrapper's Read, where keepOutbound moves the ones addressed to an AmneziaWG
// peer onto this device's queue.

// AWGBuilt reports whether this binary can run an AmneziaWG device.
func AWGBuilt() bool { return true }

type awgRuntime struct {
	dev      *awgdevice.Device
	wrap     *filteredTUN
	router   *relayRoute
	port     uint16
	peerKeys map[string]struct{} // guarded by Device.setMu
}

// StartAWG brings up the AmneziaWG device. The parameters are validated first and there is
// no default set: an empty or invalid configuration returns an error and starts nothing.
func (d *Device) StartAWG(cfg AWGConfig) error {
	if err := cfg.Params.Validate(); err != nil {
		return err
	}
	d.setMu.Lock()
	defer d.setMu.Unlock()
	d.mu.Lock()
	closed := d.closed
	d.mu.Unlock()
	if closed {
		return ErrClosed
	}
	if d.awg != nil {
		return errors.New("dataplane: the AmneziaWG device is already running")
	}

	wrap := newFilteredTUN(newNullTUN(), nil)
	router := &relayRoute{main: d.filter, awg: wrap}

	logger := &awgdevice.Logger{Verbosef: awgdevice.DiscardLogf, Errorf: awgdevice.DiscardLogf}
	if d.logf != nil {
		logger.Errorf = func(format string, args ...any) { d.logf("[dataplane/awg] "+format, args...) }
		if d.verbose {
			logger.Verbosef = func(format string, args ...any) { d.logf("[dataplane/awg] "+format, args...) }
		}
	}
	bind, listenPort, err := portedAWGBind(cfg.ListenPort)
	if err != nil {
		return err
	}
	dev := awgdevice.NewDevice(newAWGTUN(wrap, d.filter, d.mtu), bind, logger)
	// Parameters before the port, and the device is still down: it comes up only at Up.
	uapi := fmt.Sprintf("private_key=%s\n", hex.EncodeToString(d.privKey[:])) +
		cfg.Params.uapi() + fmt.Sprintf("listen_port=%d\n", listenPort)
	if err := dev.IpcSet(uapi); err != nil {
		dev.Close()
		return fmt.Errorf("dataplane: configuring the AmneziaWG device: %w", err)
	}
	if err := dev.Up(); err != nil {
		dev.Close()
		return fmt.Errorf("dataplane: bringing the AmneziaWG device up: %w", err)
	}
	port, err := awgListenPort(dev)
	if err != nil {
		dev.Close()
		return err
	}

	d.filter.route.Store(router)
	d.awg = &awgRuntime{dev: dev, wrap: wrap, router: router, port: port, peerKeys: map[string]struct{}{}}
	return nil
}

// StopAWG takes the AmneziaWG device down with its peers. A node whose organisation no
// longer allows the method, or whose parameters changed, calls it.
func (d *Device) StopAWG() { d.shutdownAWG() }

func (d *Device) shutdownAWG() {
	d.setMu.Lock()
	defer d.setMu.Unlock()
	rt := d.awg
	if rt == nil {
		return
	}
	d.awg = nil
	if len(rt.peerKeys) > 0 && d.counterEpoch != ^uint64(0) {
		d.counterEpoch++
	}
	d.filter.route.Store(nil)
	rt.dev.Close()
}

// AWGRunning reports whether the AmneziaWG device is up.
func (d *Device) AWGRunning() bool {
	d.setMu.Lock()
	defer d.setMu.Unlock()
	return d.awg != nil
}

// AWGPort reports the UDP port the AmneziaWG device is bound to.
func (d *Device) AWGPort() (uint16, error) {
	d.setMu.Lock()
	defer d.setMu.Unlock()
	if d.awg == nil {
		return 0, ErrAWGNotRunning
	}
	return d.awg.port, nil
}

// awgIPv4PortBind and portedAWGBind are ipv4PortBind and portedBind (bind_port.go) for
// amneziawg-go, whose bind has the same defect on a host without IPv6: the socket is open and
// the device reports no port, so the gateway's AmneziaWG device would not start there.
type awgIPv4PortBind struct {
	awgconn.Bind
}

func (b awgIPv4PortBind) Open(port uint16) ([]awgconn.ReceiveFunc, uint16, error) {
	fns, actual, err := b.Bind.Open(port)
	if err == nil && actual == 0 && port != 0 {
		actual = port
	}
	return fns, actual, err
}

func portedAWGBind(listenPort uint16) (awgconn.Bind, uint16, error) {
	bind := awgconn.NewDefaultBind()
	if ipv6Available() {
		return bind, listenPort, nil
	}
	if listenPort == 0 {
		p, err := freeUDP4Port()
		if err != nil {
			return nil, 0, err
		}
		listenPort = p
	}
	return awgIPv4PortBind{Bind: bind}, listenPort, nil
}

func awgListenPort(dev *awgdevice.Device) (uint16, error) {
	raw, err := dev.IpcGet()
	if err != nil {
		return 0, fmt.Errorf("dataplane: reading AmneziaWG device state: %w", err)
	}
	for _, line := range strings.Split(raw, "\n") {
		if value, ok := strings.CutPrefix(strings.TrimSpace(line), "listen_port="); ok {
			port, convErr := strconv.ParseUint(value, 10, 16)
			if convErr != nil {
				return 0, fmt.Errorf("dataplane: AmneziaWG device reported listen port %q: %w", value, convErr)
			}
			return uint16(port), nil
		}
	}
	return 0, errors.New("dataplane: AmneziaWG device reported no listen port")
}

// applyAWGPeersLocked makes the AmneziaWG device's peer set the one given, removing the
// peers that are gone. The caller holds setMu and has validated the peers.
func (d *Device) applyAWGPeersLocked(peers []Peer) error {
	rt := d.awg
	if rt == nil {
		if len(peers) > 0 {
			return ErrAWGNotRunning
		}
		return nil
	}
	var b strings.Builder
	seen := make(map[string]struct{}, len(peers))
	addrs := make(map[netip.Addr]struct{}, len(peers))
	for _, p := range peers {
		seen[strings.ToLower(strings.TrimSpace(p.PublicKey))] = struct{}{}
	}
	for key := range rt.peerKeys {
		if _, stays := seen[key]; !stays {
			fmt.Fprintf(&b, "public_key=%s\nremove=true\n", key)
		}
	}
	for _, p := range peers {
		fmt.Fprintf(&b, "public_key=%s\nreplace_allowed_ips=true\n", strings.ToLower(strings.TrimSpace(p.PublicKey)))
		for _, aip := range p.AllowedIPs {
			fmt.Fprintf(&b, "allowed_ip=%s\n", aip.String())
			addrs[aip.Addr().Unmap()] = struct{}{}
		}
		if p.PresharedKey != "" {
			fmt.Fprintf(&b, "preshared_key=%s\n", strings.ToLower(strings.TrimSpace(p.PresharedKey)))
		}
		fmt.Fprintf(&b, "persistent_keepalive_interval=%d\n", p.PersistentKeepalive)
	}

	changed := len(seen) != len(rt.peerKeys)
	for key := range seen {
		if _, exists := rt.peerKeys[key]; !exists {
			changed = true
		}
	}
	if changed {
		if d.counterEpoch == ^uint64(0) {
			return errors.New("dataplane: counter epoch exhausted")
		}
		d.counterEpoch++
	}
	if b.Len() > 0 {
		if err := rt.dev.IpcSet(b.String()); err != nil {
			return fmt.Errorf("dataplane: applying %d AmneziaWG peer(s): %w", len(peers), err)
		}
	}
	rt.peerKeys = seen
	rt.router.awgAddrs.Store(&addrs)
	return nil
}

// awgIpcGet is the AmneziaWG device's UAPI state, or "" when it is not running. The
// caller holds setMu. It carries the private key and the parameters: parse, never log.
func (d *Device) awgIpcGet() string {
	if d.awg == nil {
		return ""
	}
	raw, err := d.awg.dev.IpcGet()
	if err != nil {
		return ""
	}
	return raw
}

// awgTUN presents the AmneziaWG wrapper to amneziawg-go, whose tun.Device is a distinct
// type from wireguard-go's with the same methods. It has no kernel or stack behind it: Read
// serves the relay queue only, and Write is the first wrapper's.
type awgTUN struct {
	f      *filteredTUN
	main   *filteredTUN
	mtu    int
	events chan awgtun.Event
	once   sync.Once
}

func newAWGTUN(f, main *filteredTUN, mtu int) *awgTUN {
	// No EventUp is queued: amneziawg-go would bring itself up the moment it is created,
	// opening the socket and starting its receive routines while StartAWG is still writing
	// the parameters they read. StartAWG calls Up once the configuration is in.
	return &awgTUN{f: f, main: main, mtu: mtu, events: make(chan awgtun.Event, 1)}
}

func (a *awgTUN) File() *os.File { return nil }
func (a *awgTUN) Read(bufs [][]byte, sizes []int, offset int) (int, error) {
	return a.f.readMerged(bufs, sizes, offset)
}
func (a *awgTUN) Write(bufs [][]byte, offset int) (int, error) { return a.main.Write(bufs, offset) }
func (a *awgTUN) MTU() (int, error)                            { return a.mtu, nil }
func (a *awgTUN) Name() (string, error)                        { return "awg0", nil }
func (a *awgTUN) Events() <-chan awgtun.Event                  { return a.events }
func (a *awgTUN) BatchSize() int                               { return 1 }
func (a *awgTUN) Close() error {
	err := a.f.Close()
	a.once.Do(func() { close(a.events) })
	return err
}
