//go:build linux && !android

package dataplane

import (
	"errors"
	"fmt"
	"os/exec"
	"strconv"

	"golang.zx2c4.com/wireguard/tun"
)

// platformTUN creates the kernel TUN interface and configures it with iproute2.
func platformTUN(cfg Config) (*tunBackend, error) {
	// A TUN device made by this process vanishes with it, addresses and routes included, so
	// nothing is left behind by a crash or a kill. The one thing that can be there is a persistent
	// device of the same name made by something else (an earlier tool, a failed script): it is
	// removed if it is a TUN device and refused if it is anything else.
	if err := clearStaleTUN("/sys", cfg.InterfaceName, func(n string) error { return run("ip", "link", "del", "dev", n) }); err != nil {
		return nil, err
	}

	dev, err := tun.CreateTUN(cfg.InterfaceName, cfg.MTU)
	if err != nil {
		return nil, fmt.Errorf("dataplane: creating TUN %s (needs /dev/net/tun and CAP_NET_ADMIN): %w", cfg.InterfaceName, err)
	}

	name, err := dev.Name()
	if err != nil {
		_ = dev.Close()
		return nil, fmt.Errorf("dataplane: reading TUN name: %w", err)
	}

	b := &tunBackend{dev: dev, name: name}
	if err := b.configure(cfg); err != nil {
		_ = dev.Close()
		return nil, err
	}
	return b, nil
}

// configure gives the interface its addresses and brings it up.
//
// The address carries the overlay prefix length, not /32, so the connected route it
// creates covers every peer in the range. With a /32 the interface would come up and
// no packet would ever be sent to it, which looks identical to a broken tunnel.
func (b *tunBackend) configure(cfg Config) error {
	if err := run("ip", "link", "set", "dev", b.name, "mtu", strconv.Itoa(cfg.MTU)); err != nil {
		return err
	}
	useIPv6 := KernelHasIPv6()
	configured := 0
	for _, p := range cfg.Addresses {
		family := "-4"
		if p.Addr().Is6() {
			if !useIPv6 {
				if cfg.Logf != nil {
					cfg.Logf("this kernel has no IPv6: %s runs without its overlay address %s", b.name, p.Addr())
				}
				continue
			}
			family = "-6"
			if err := enableInterfaceIPv6("/proc", b.name); err != nil {
				return fmt.Errorf("dataplane: turning IPv6 on for %s: %w", b.name, err)
			}
		}
		if err := run("ip", family, "addr", "add", p.String(), "dev", b.name); err != nil {
			return err
		}
		configured++
	}
	if configured == 0 {
		return errors.New("dataplane: this kernel has no IPv6 and the node has no IPv4 overlay address")
	}
	return run("ip", "link", "set", "dev", b.name, "up")
}

func run(name string, args ...string) error {
	cmd := exec.Command(name, args...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("dataplane: %s %v failed: %w: %s", name, args, err, string(out))
	}
	return nil
}
