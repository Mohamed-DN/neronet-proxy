package dataplane

import (
	"context"
	"errors"
	"fmt"
	"github.com/sovereign/proxy/v4/pkg/sockmark"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"time"

	"golang.zx2c4.com/wireguard/tun"
)

// ErrTUNUnsupported is returned when the kernel TUN mode cannot run here.
var ErrTUNUnsupported = errors.New("dataplane: kernel TUN mode is only implemented on Linux, macOS and Windows")

// tunBackend uses a kernel TUN interface. The host stack does the routing, so the
// node dials with the standard library and every process in the network namespace
// sees the overlay, not just this one.
//
// It needs /dev/net/tun and CAP_NET_ADMIN. Interface configuration goes through
// iproute2 rather than raw netlink: the spike needs to learn whether the capability
// is there at all, and a netlink library would be a dependency bought before that
// question is answered.
type tunBackend struct {
	dev  tun.Device
	name string
}

func newTUNBackend(cfg Config) (*tunBackend, error) {
	if cfg.ExternalTUN != nil {
		return &tunBackend{dev: cfg.ExternalTUN, name: "external"}, nil
	}
	return platformTUN(cfg)
}

func (b *tunBackend) tunDevice() tun.Device { return b.dev }

func (b *tunBackend) dialContext(ctx context.Context, network, address string) (net.Conn, error) {
	// No local address is bound: the connected route created by configure already
	// selects the overlay address as the source for overlay destinations.
	var d net.Dialer
	return d.DialContext(ctx, network, address)
}

func (b *tunBackend) listen(network, address string) (net.Listener, error) {
	return net.Listen(network, address)
}

func (b *tunBackend) ping(ctx context.Context, dst netip.Addr) (time.Duration, error) {
	return 0, fmt.Errorf("%w: %s mode; the kernel interface answers the host's own ping", ErrPingUnsupported, ModeTUN)
}

func (b *tunBackend) wake(dst netip.AddrPort, payload []byte) error {
	c, err := sockmark.DialUDP("udp", nil, net.UDPAddrFromAddrPort(dst))
	if err != nil {
		return err
	}
	defer c.Close()
	_, err = c.Write(payload)
	return err
}

func (b *tunBackend) close() error {
	return b.dev.Close()
}

// InterfaceName reports the name the kernel gave the interface, which is not always
// the one requested.
func (b *tunBackend) InterfaceName() string { return b.name }

// clearStaleTUN removes an interface called name when it is a TUN device left over from before, and
// does nothing when there is none. An interface of that name that is not a TUN device is somebody
// else's: it is an error, never deleted. sysRoot is "/sys" (a directory of the same shape in tests).
func clearStaleTUN(sysRoot, name string, del func(string) error) error {
	dir := filepath.Join(sysRoot, "class", "net", name)
	if _, err := os.Stat(dir); err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("dataplane: looking at interface %s: %w", name, err)
	}
	if _, err := os.Stat(filepath.Join(dir, "tun_flags")); err != nil {
		return fmt.Errorf("dataplane: an interface named %s exists and is not a TUN device; it is not removed", name)
	}
	if err := del(name); err != nil {
		return fmt.Errorf("dataplane: removing the leftover TUN device %s: %w", name, err)
	}
	return nil
}
