package clientcore

import (
	"fmt"

	"github.com/sovereign/proxy/v4/pkg/sockmark"
)

// Routing for a full-tunnel exit (ADR 0032 addendum). With an exit chosen, the whole computer goes into the
// tunnel interface, except what must not: the service own sockets (they carry the packet mark, so the
// transport to the exit, the control plane and the relays reach their real destinations), and the
// destinations the main table knows better than "default" (the local network). It is the policy routing
// wg-quick uses, with our mark, in a table and at priorities of our own:
//
//	ip rule  pref 17000  table main suppress_prefixlength 0      the main table, without its default route
//	ip rule  pref 17001  not fwmark <mark>  table 17999          everything else, to the tunnel
//	ip route table 17999 default dev nero0
//
// Nothing here edits the main table, so nothing of someone else is touched, and everything added is under
// the two priorities and the one table named above, which is all Remove deletes. Rules outlive a service
// that was killed, which is why the service removes them again at the next start.

const (
	exitTable        = 17999
	exitPrefSuppress = 17000
	exitPrefMark     = 17001
)

type exitRoutes struct {
	run func(stdin, name string, args ...string) error
	// hasIPv6 is asked at every Install. A kernel with none would refuse the IPv6 half, and no IPv6 packet
	// can leave such a host by any way. IPv6 that is only off on some interface keeps both halves.
	hasIPv6 func() bool
}

func newExitRoutes(run func(stdin, name string, args ...string) error) *exitRoutes {
	return &exitRoutes{run: run, hasIPv6: func() bool { return true }}
}

func (x *exitRoutes) ip(args ...string) error { return x.run("", "ip", args...) }

// Install puts the routes in place. A failure takes back what was already added, and is an error: an exit
// whose routes are not there would send its traffic the open way.
func (x *exitRoutes) Install() error {
	families := []string{"-4", "-6"}
	if !x.hasIPv6() {
		families = families[:1]
	}
	for _, fam := range families {
		steps := [][]string{
			{fam, "route", "replace", "default", "dev", tunInterface, "table", fmt.Sprint(exitTable)},
			{fam, "rule", "add", "not", "fwmark", fmt.Sprintf("%#x", sockmark.ServiceMark), "table", fmt.Sprint(exitTable), "pref", fmt.Sprint(exitPrefMark)},
			{fam, "rule", "add", "table", "main", "suppress_prefixlength", "0", "pref", fmt.Sprint(exitPrefSuppress)},
		}
		for _, s := range steps {
			if err := x.ip(s...); err != nil {
				_ = x.Remove()
				return fmt.Errorf("routing everything into the tunnel: %w", err)
			}
		}
	}
	return nil
}

// Remove deletes exactly what Install added. What is not there is not an error.
func (x *exitRoutes) Remove() error {
	for _, fam := range []string{"-4", "-6"} {
		_ = x.ip(fam, "rule", "del", "pref", fmt.Sprint(exitPrefMark))
		_ = x.ip(fam, "rule", "del", "pref", fmt.Sprint(exitPrefSuppress))
		_ = x.ip(fam, "route", "flush", "table", fmt.Sprint(exitTable))
	}
	return nil
}
