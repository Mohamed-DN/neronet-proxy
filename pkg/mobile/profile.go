package mobile

import (
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync/atomic"

	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun"

	"github.com/sovereign/proxy/v4/pkg/sockmark"
)

// Profile is one imported WireGuard profile, up. It is stock WireGuard and has nothing to do with the node. It lives
// in this library because an Android process can hold only one Go runtime: two keep their goroutine in the same
// thread-local slot, and a signal handler of one then reads the other's (seen as a crash of the app without a
// message). com.wireguard.android's own library, libwg-go.so, is a second runtime and must not be loaded.
type Profile struct {
	dev *device.Device
}

// PeerStats are the counters of one peer. LastHandshakeMs is wall-clock milliseconds, 0 for never.
type PeerStats struct {
	PublicKey       string
	RxBytes         int64
	TxBytes         int64
	LastHandshakeMs int64
}

// ProfileStats is the peers of a profile, as a list gomobile can carry.
type ProfileStats struct {
	items []*PeerStats
}

// Size is how many peers there are.
func (s *ProfileStats) Size() int { return len(s.items) }

// At is the i-th peer.
func (s *ProfileStats) At(i int) *PeerStats {
	if i < 0 || i >= len(s.items) {
		return nil
	}
	return s.items[i]
}

// StartProfile brings a profile up on the interface the VpnService made. tunFD is the profile's from the call on,
// whatever the outcome. settings is the configuration in wireguard-go's own form (Config.toWgUserspaceString()).
// Every UDP socket goes through p before a packet leaves by it.
func StartProfile(tunFD int, settings string, p Protector) (*Profile, error) {
	dev, err := deviceFromFD(tunFD)
	if err != nil {
		return nil, fmt.Errorf("the interface could not be used: %w", err)
	}
	if p == nil {
		_ = dev.Close()
		return nil, errors.New("a protector is required")
	}
	return startProfile(dev, conn.NewStdNetBind(), settings, p.Protect)
}

func startProfile(dev tun.Device, bind conn.Bind, settings string, protect sockmark.Protector) (*Profile, error) {
	// The engine logs a settings line it cannot read as it is, and a line can be a key.
	var configured atomic.Bool
	logger := device.NewLogger(device.LogLevelError, "[profile] ")
	logged := logger.Errorf
	logger.Errorf = func(format string, args ...any) {
		if configured.Load() {
			logged(format, args...)
		}
	}
	wg := device.NewDevice(dev, &protectedBind{Bind: bind, protect: protect}, logger)
	err := wg.IpcSet(settings)
	configured.Store(true)
	if err != nil {
		wg.Close()
		// The error can quote the line that was refused, and a line can be a key.
		return nil, errors.New("the profile's settings were refused")
	}
	// The phone always dials the gateway: an address the gateway answers from is not to replace the profile's.
	wg.DisableSomeRoamingForBrokenMobileSemantics()
	if err := wg.Up(); err != nil {
		wg.Close()
		return nil, fmt.Errorf("the profile could not be brought up: %w", err)
	}
	return &Profile{dev: wg}, nil
}

// Stop takes the profile down and closes its interface. It is safe to call twice.
func (p *Profile) Stop() { p.dev.Close() }

// Stats reads the counters. The device's settings hold the private key, so only what is named here leaves them.
func (p *Profile) Stats() (*ProfileStats, error) {
	settings, err := p.dev.IpcGet()
	if err != nil {
		return nil, err
	}
	out := &ProfileStats{}
	var peer *PeerStats
	for _, line := range strings.Split(settings, "\n") {
		key, value, _ := strings.Cut(line, "=")
		if key == "public_key" {
			raw, err := hex.DecodeString(value)
			if err != nil {
				return nil, errors.New("a peer without a readable key")
			}
			peer = &PeerStats{PublicKey: base64.StdEncoding.EncodeToString(raw)}
			out.items = append(out.items, peer)
			continue
		}
		if peer == nil {
			continue
		}
		n, _ := strconv.ParseInt(value, 10, 64)
		switch key {
		case "rx_bytes":
			peer.RxBytes = n
		case "tx_bytes":
			peer.TxBytes = n
		case "last_handshake_time_sec":
			peer.LastHandshakeMs += n * 1000
		case "last_handshake_time_nsec":
			peer.LastHandshakeMs += n / 1_000_000
		}
	}
	return out, nil
}

// protectedBind takes the sockets out of the tunnel as soon as they are open, before the device sends by them.
type protectedBind struct {
	conn.Bind
	protect sockmark.Protector
}

func (b *protectedBind) Open(port uint16) ([]conn.ReceiveFunc, uint16, error) {
	fns, actual, err := b.Bind.Open(port)
	if err != nil {
		return nil, 0, err
	}
	if err := sockmark.ProtectBindWith(b.protect, b.Bind); err != nil {
		_ = b.Bind.Close()
		return nil, 0, err
	}
	return fns, actual, nil
}
