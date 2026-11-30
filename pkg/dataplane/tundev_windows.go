//go:build windows

package dataplane

import (
	"errors"
	"fmt"
	"net/netip"

	"golang.org/x/sys/windows"
	"golang.zx2c4.com/wireguard/tun"
	"golang.zx2c4.com/wireguard/windows/tunnel/winipcfg"
)

// platformTUN creates a Wintun adapter and gives it the overlay addresses and one on-link route per
// overlay prefix: the mesh prefix only, never a default route. It needs wintun.dll next to the
// executable (or in System32) and an elevated process or the SYSTEM account; the adapter vanishes when
// the device is closed or the process ends, and takes its addresses and routes with it.
func platformTUN(cfg Config) (*tunBackend, error) {
	dev, err := tun.CreateTUN(cfg.InterfaceName, cfg.MTU)
	if err != nil {
		return nil, fmt.Errorf("dataplane: creating Wintun adapter %s (needs wintun.dll next to the program and an elevated process): %w", cfg.InterfaceName, err)
	}
	name, err := dev.Name()
	if err != nil {
		_ = dev.Close()
		return nil, fmt.Errorf("dataplane: reading adapter name: %w", err)
	}
	native, ok := dev.(*tun.NativeTun)
	if !ok {
		_ = dev.Close()
		return nil, errors.New("dataplane: the Wintun device has an unexpected type")
	}
	if err := configureWintun(winipcfg.LUID(native.LUID()), cfg); err != nil {
		_ = dev.Close()
		return nil, err
	}
	return &tunBackend{dev: dev, name: name}, nil
}

// configureWintun sets MTU, addresses and routes through the IP helper API, as the WireGuard client for
// Windows does. The address carries the overlay prefix length and the route for that prefix is added
// explicitly, so that the peers of the range are reached over the adapter.
func configureWintun(luid winipcfg.LUID, cfg Config) error {
	var v4, v6 []netip.Prefix
	for _, p := range cfg.Addresses {
		if p.Addr().Is4() || p.Addr().Is4In6() {
			v4 = append(v4, netip.PrefixFrom(p.Addr().Unmap(), p.Bits()))
		} else {
			v6 = append(v6, p)
		}
	}
	set := func(family winipcfg.AddressFamily, addrs []netip.Prefix) error {
		if len(addrs) == 0 {
			return nil
		}
		if err := luid.SetIPAddressesForFamily(family, addrs); err != nil {
			return fmt.Errorf("dataplane: setting the adapter addresses: %w", err)
		}
		// The interface row exists once it has an address; the MTU is set on it then.
		ipif, err := luid.IPInterface(family)
		if err != nil {
			return fmt.Errorf("dataplane: reading the adapter's IP interface: %w", err)
		}
		ipif.NLMTU = uint32(cfg.MTU)
		ipif.UseAutomaticMetric = false
		ipif.Metric = 0
		if err := ipif.Set(); err != nil {
			return fmt.Errorf("dataplane: setting the adapter MTU: %w", err)
		}
		unspec := netip.IPv4Unspecified()
		if family == windows.AF_INET6 {
			unspec = netip.IPv6Unspecified()
		}
		// The IP stack makes the on-link route of a prefix when the address is added; add it only if it is
		// not there, so the mesh prefix is routed into the adapter either way.
		for _, a := range addrs {
			dst := a.Masked()
			if _, err := luid.Route(dst, unspec); err == nil {
				continue
			}
			if err := luid.AddRoute(dst, unspec, 0); err != nil && err != windows.ERROR_OBJECT_ALREADY_EXISTS {
				return fmt.Errorf("dataplane: adding the mesh route %s: %w", dst, err)
			}
		}
		return nil
	}
	if err := set(windows.AF_INET, v4); err != nil {
		return err
	}
	return set(windows.AF_INET6, v6)
}
