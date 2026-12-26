package serversetup

import (
	"context"
	"fmt"
	"net/netip"
	"slices"
	"strings"
	"time"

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
	// lanOwn are those addresses as well: nothing on this computer is opened, one by one either, but for lanPrograms.
	lanOwn      = "NERONET_LAN_OWN"
	lanPrograms = "NERONET_LAN_OWN_PROGRAMS"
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
	// Moved says that this computer has an address now that is not kept closed.
	Moved bool `json:"moved"`
	// Programs are the ports of this computer that can be opened like the things of the home.
	Programs []uint16 `json:"programs"`
}

// HomeNetwork reads the state of the home network.
func (i *Installer) HomeNetwork() HomeState {
	env, _ := readEnv(i.Dir)
	s := HomeState{Network: homenet.Network(), Open: env[lanSetting]}
	if p, err := netip.ParsePrefix(s.Network); err == nil {
		s.WholeFits = p.Bits() >= widestWhole
	}
	s.Whole = s.Open != "" && env[lanWhole] == "true"
	if s.Open != "" {
		kept := strings.Split(env[lanOwn], ",")
		s.Moved = slices.ContainsFunc(ownAddresses(s.Open, homenet.Interfaces()), func(a string) bool { return !slices.Contains(kept, a) })
	}
	s.Programs = []uint16{}
	for _, text := range strings.Split(env[lanPrograms], ",") {
		if at, err := netip.ParseAddrPort(strings.TrimSpace(text)); err == nil && !slices.Contains(s.Programs, at.Port()) {
			s.Programs = append(s.Programs, at.Port())
		}
	}
	return s
}

// maxPrograms is how many programs of this computer are opened at most: each one is written for every address it has.
const maxPrograms = 16

// ownAddresses are the addresses of this computer in a network, which stay closed.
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

// SetHomeNetwork lets the server open things of this machine's network, all of it, or nothing any more, and the programs of
// this computer at the ports given. Allowing it opens nothing by itself.
func (i *Installer) SetHomeNetwork(ctx context.Context, open, whole bool, programs []uint16) error {
	rec := i.Status().Record
	if rec == nil || !rec.Ready {
		return &Problem{Code: "no_server"}
	}
	// The files of an older server do not hand the setting on.
	if semver.Compare(i.Version, rec.Version) > 0 {
		return &Problem{Code: "update_first"}
	}
	values := map[string]string{lanSetting: "", lanWhole: "", lanExcept: "", lanOwn: "", lanPrograms: ""}
	if open || whole {
		s := i.HomeNetwork()
		if s.Network == "" || (whole && !s.WholeFits) {
			return &Problem{Code: "no_home_network"}
		}
		if len(programs) > maxPrograms || slices.Contains(programs, 0) {
			return &Problem{Code: "bad_request"}
		}
		values[lanSetting] = s.Network
		own := ownAddresses(s.Network, homenet.Interfaces())
		values[lanOwn] = strings.Join(own, ",")
		var named []string
		for _, a := range own {
			for _, port := range programs {
				named = append(named, fmt.Sprintf("%s:%d", a, port))
			}
		}
		values[lanPrograms] = strings.Join(named, ",")
		if whole {
			values[lanWhole] = "true"
			values[lanExcept] = values[lanOwn]
		}
	}
	return i.run(ctx, "network", func(ctx context.Context) error {
		i.step("start")
		// It is here already: nothing is downloaded.
		ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
		defer cancel()
		s := rec.Settings
		if s.Door && !open && !whole {
			var err error
			if s, err = i.closeDoor(ctx, s); err != nil {
				return err
			}
		}
		if err := writeEnv(i.Dir, s, values); err != nil {
			return err
		}
		if s.Waker && !open && !whole {
			if _, err := i.compose(ctx, s, "rm", "--stop", "--force", "waker"); err != nil {
				return err
			}
		}
		if s.Waker != (open || whole) {
			s.Waker = open || whole
			if err := i.rewrite(s); err != nil {
				return err
			}
		}
		return i.gateway(ctx, s)
	})
}

// SetDoor starts the program that opens web pages of the home over https beside the gateway, or takes it away (ADR 0064).
// It opens none by itself: an administrator chooses in the site. It reaches the home network, so that has to be on.
func (i *Installer) SetDoor(ctx context.Context, on bool) error {
	rec := i.Status().Record
	if rec == nil || !rec.Ready {
		return &Problem{Code: "no_server"}
	}
	if semver.Compare(i.Version, rec.Version) > 0 {
		return &Problem{Code: "update_first"}
	}
	if on && i.HomeNetwork().Open == "" {
		return &Problem{Code: "no_home_network"}
	}
	return i.run(ctx, "door", func(ctx context.Context) error {
		i.step("start")
		ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
		defer cancel()
		s := rec.Settings
		var err error
		if !on {
			s, err = i.closeDoor(ctx, s)
		} else {
			s.Door = true
			err = i.rewrite(s)
		}
		if err != nil {
			return err
		}
		return i.gateway(ctx, s)
	})
}

// closeDoor takes the door away. Its volume with the key of the certificate stays, for when it is wanted again.
func (i *Installer) closeDoor(ctx context.Context, s Settings) (Settings, error) {
	if !s.Door {
		return s, nil
	}
	if _, err := i.compose(ctx, s, "rm", "--stop", "--force", "door"); err != nil {
		return s, err
	}
	s.Door = false
	return s, i.rewrite(s)
}

// rewrite changes the files and the settings of a server that is complete.
func (i *Installer) rewrite(s Settings) error {
	if err := writeCompose(i.Dir, s, i.Images); err != nil {
		return err
	}
	return i.remember(Record{Settings: s, Version: i.Version, Ready: true})
}

// gateway starts the gateway with its settings as they are now, and the door with it where there is one.
func (i *Installer) gateway(ctx context.Context, s Settings) error {
	services := []string{"gateway"}
	if s.Door {
		services = append(services, "door")
	}
	if s.Waker {
		services = append(services, "waker")
	}
	_, err := i.up(ctx, s, []string{"up", "--detach", "--no-build", "--no-deps"}, services...)
	return err
}
