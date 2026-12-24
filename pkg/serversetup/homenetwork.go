package serversetup

import (
	"context"
	"net/netip"
	"slices"
	"strings"

	"golang.org/x/mod/semver"

	"github.com/sovereign/proxy/v4/pkg/homenet"
)

const (
	// lanSetting names the networks whose printers, cameras and the like the server's node may open for the people the
	// administrator chooses (ADR 0058). Empty, as at the start, is none.
	lanSetting = "NERONET_LAN_NETWORKS"
	// lanWhole lets the administrator open those networks whole (ADR 0061), and lanExcept keeps this computer out of
	// it: the node runs in a container and cannot know the addresses of the computer around it.
	lanWhole  = "NERONET_LAN_WHOLE"
	lanExcept = "NERONET_LAN_WHOLE_EXCEPT"
)

// widestWhole is the largest network a node carries whole.
const widestWhole = 16

// HomeState is what this machine's network allows, and what of it is on.
type HomeState struct {
	// Network is the private network this machine is in, empty when it is in none.
	Network string `json:"network"`
	// Open is the network whose things can be opened one by one, empty when that is off.
	Open string `json:"open"`
	// WholeFits says whether Network is small enough to be opened whole, and Whole whether that is allowed.
	WholeFits bool `json:"wholeFits"`
	Whole     bool `json:"whole"`
	// Moved says that this computer has an address now that was not kept out when the network was opened whole.
	Moved bool `json:"moved"`
}

// HomeNetwork reads the state of the home network.
func (i *Installer) HomeNetwork() HomeState {
	env, _ := readEnv(i.Dir)
	s := HomeState{Network: homenet.Network(), Open: env[lanSetting]}
	if p, err := netip.ParsePrefix(s.Network); err == nil {
		s.WholeFits = p.Bits() >= widestWhole
	}
	s.Whole = s.Open != "" && env[lanWhole] == "true"
	if s.Whole {
		kept := strings.Split(env[lanExcept], ",")
		s.Moved = slices.ContainsFunc(ownAddresses(s.Open, homenet.Interfaces()), func(a string) bool { return !slices.Contains(kept, a) })
	}
	return s
}

// ownAddresses are the addresses of this computer in a network, which stay closed when that is opened whole.
func ownAddresses(network string, mine []netip.Prefix) []string {
	whole, err := netip.ParsePrefix(network)
	if err != nil {
		return nil
	}
	var out []string
	for _, p := range mine {
		if a := p.Addr(); whole.Contains(a) {
			out = append(out, a.String())
		}
	}
	slices.Sort(out)
	return slices.Compact(out)
}

// SetHomeNetwork lets the server open things of this machine's network, all of it, or nothing any more. Allowing it
// opens nothing by itself.
func (i *Installer) SetHomeNetwork(ctx context.Context, open, whole bool) error {
	rec := i.Status().Record
	if rec == nil || !rec.Ready {
		return &Problem{Code: "no_server"}
	}
	// The files of an older server do not hand the setting on.
	if semver.Compare(i.Version, rec.Version) > 0 {
		return &Problem{Code: "update_first"}
	}
	values := map[string]string{lanSetting: "", lanWhole: "", lanExcept: ""}
	if open || whole {
		s := i.HomeNetwork()
		if s.Network == "" || (whole && !s.WholeFits) {
			return &Problem{Code: "no_home_network"}
		}
		values[lanSetting] = s.Network
		if whole {
			values[lanWhole] = "true"
			values[lanExcept] = strings.Join(ownAddresses(s.Network, homenet.Interfaces()), ",")
		}
	}
	return i.run(ctx, "network", func(ctx context.Context) error {
		i.step("start")
		if err := writeEnv(i.Dir, rec.Settings, values); err != nil {
			return err
		}
		_, err := i.compose(ctx, rec.Settings, "up", "--detach", "--no-build", "--no-deps", "gateway")
		return err
	})
}
