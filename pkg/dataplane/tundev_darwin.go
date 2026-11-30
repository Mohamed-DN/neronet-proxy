//go:build darwin

package dataplane

import (
	"fmt"
	"net/netip"
	"os/exec"
	"strconv"
	"strings"

	"golang.zx2c4.com/wireguard/tun"
)

// Absolute paths: launchd's PATH is minimal, and both commands are part of macOS.
const (
	ifconfigBin = "/sbin/ifconfig"
	routeBin    = "/sbin/route"
)

// platformTUN creates a utun device and gives it the overlay addresses and one route per overlay prefix: the
// mesh prefix only, never a default route. It needs root. The device vanishes when it is closed or the
// process ends, and takes its addresses and routes with it.
func platformTUN(cfg Config) (*tunBackend, error) {
	dev, err := tun.CreateTUN(cfg.InterfaceName, cfg.MTU)
	if err != nil {
		return nil, fmt.Errorf("dataplane: creating utun %s (needs root; the unit may be in use): %w", cfg.InterfaceName, err)
	}
	name, err := dev.Name()
	if err != nil {
		_ = dev.Close()
		return nil, fmt.Errorf("dataplane: reading the utun name: %w", err)
	}
	b := &tunBackend{dev: dev, name: name}
	if err := b.configure(cfg); err != nil {
		_ = dev.Close()
		return nil, err
	}
	return b, nil
}

// ifconfigCommands returns the argv lists that give iface its addresses, set its MTU and bring it up. The
// address carries the overlay prefix length (as a netmask), and a utun is point to point, so the peer end is
// the address itself. Addresses are added with alias so that a second one does not replace the first.
func ifconfigCommands(iface string, addrs []netip.Prefix, mtu int) [][]string {
	var cmds [][]string
	for _, p := range addrs {
		a := p.Addr().Unmap()
		if a.Is4() {
			cmds = append(cmds, []string{ifconfigBin, iface, "inet", a.String(), a.String(), "netmask", v4Netmask(p.Bits()), "alias"})
		} else {
			cmds = append(cmds, []string{ifconfigBin, iface, "inet6", a.String(), "prefixlen", strconv.Itoa(p.Bits()), "alias"})
		}
	}
	return append(cmds, []string{ifconfigBin, iface, "mtu", strconv.Itoa(mtu), "up"})
}

// routeCommands returns the argv lists that send each overlay prefix into iface.
func routeCommands(iface string, addrs []netip.Prefix) [][]string {
	var cmds [][]string
	seen := map[netip.Prefix]bool{}
	for _, p := range addrs {
		m := netip.PrefixFrom(p.Addr().Unmap(), p.Bits()).Masked()
		if seen[m] {
			continue
		}
		seen[m] = true
		argv := []string{routeBin, "-n", "add"}
		if m.Addr().Is6() {
			argv = append(argv, "-inet6")
		}
		cmds = append(cmds, append(argv, "-net", m.String(), "-interface", iface))
	}
	return cmds
}

func v4Netmask(bits int) string {
	m := uint32(0xffffffff) << (32 - bits)
	return netip.AddrFrom4([4]byte{byte(m >> 24), byte(m >> 16), byte(m >> 8), byte(m)}).String()
}

func (b *tunBackend) configure(cfg Config) error {
	for _, argv := range ifconfigCommands(b.name, cfg.Addresses, cfg.MTU) {
		if err := run(argv[0], argv[1:]...); err != nil {
			return err
		}
	}
	for _, argv := range routeCommands(b.name, cfg.Addresses) {
		// The connected route of the address may already be there; that is the route we want.
		if err := run(argv[0], argv[1:]...); err != nil && !strings.Contains(err.Error(), "File exists") {
			return err
		}
	}
	return nil
}

func run(name string, args ...string) error {
	out, err := exec.Command(name, args...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("dataplane: %s %v failed: %w: %s", name, args, err, string(out))
	}
	return nil
}
