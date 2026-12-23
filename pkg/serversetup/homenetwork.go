package serversetup

import (
	"context"
	"net"
	"net/netip"

	"golang.org/x/mod/semver"
)

// lanSetting names the networks whose printers, cameras and the like the server's node may open for the people the
// administrator chooses (ADR 0058). Empty, as at the start, is none.
const lanSetting = "NERONET_LAN_NETWORKS"

// HomeNetwork is the private network this machine is in, empty when it is in none, and the one that is open now.
func (i *Installer) HomeNetwork() (found, open string) {
	env, _ := readEnv(i.Dir)
	return networkOf(HomeAddress(), interfacePrefixes()), env[lanSetting]
}

// networkOf is the network in CIDR form that an address of this machine belongs to.
func networkOf(address string, mine []netip.Prefix) string {
	a, err := netip.ParseAddr(address)
	if err != nil || !a.Is4() || !a.IsPrivate() {
		return ""
	}
	for _, p := range mine {
		if p.Addr() != a {
			continue
		}
		// An interface can claim more than a private range, and the node would refuse that.
		if widest := map[byte]int{10: 8, 172: 12, 192: 16}[a.As4()[0]]; p.Bits() < widest {
			p = netip.PrefixFrom(a, widest)
		}
		return p.Masked().String()
	}
	return ""
}

func interfacePrefixes() []netip.Prefix {
	var mine []netip.Prefix
	addrs, _ := net.InterfaceAddrs()
	for _, a := range addrs {
		if p, err := netip.ParsePrefix(a.String()); err == nil {
			mine = append(mine, p)
		}
	}
	return mine
}

// OpenHomeNetwork lets the server open things of this machine's network, or no longer. Opening it opens none by itself.
func (i *Installer) OpenHomeNetwork(ctx context.Context, open bool) error {
	rec := i.Status().Record
	if rec == nil || !rec.Ready {
		return &Problem{Code: "no_server"}
	}
	// The files of an older server do not hand the setting on.
	if semver.Compare(i.Version, rec.Version) > 0 {
		return &Problem{Code: "update_first"}
	}
	network := ""
	if open {
		if network, _ = i.HomeNetwork(); network == "" {
			return &Problem{Code: "no_home_network"}
		}
	}
	return i.run(ctx, "network", func(ctx context.Context) error {
		i.step("start")
		if err := writeEnv(i.Dir, rec.Settings, map[string]string{lanSetting: network}); err != nil {
			return err
		}
		_, err := i.compose(ctx, rec.Settings, "up", "--detach", "--no-build", "--no-deps", "gateway")
		return err
	})
}
