package clientcore

import (
	"context"
	"fmt"
	"net"
	"strings"
	"sync"
	"time"

	"github.com/sovereign/proxy/v4/pkg/sockmark"
)

// Routing for a full-tunnel exit on Windows and macOS (ADR 0032 addendum, ADR 0040 addenda).
//
// Neither system has the packet mark the Linux routing uses to tell the service's own sockets from everybody
// else's, so the two halves are done differently:
//
//   - everybody else goes into the tunnel interface with two routes of half the address space each, 0.0.0.0/1 and
//     128.0.0.0/1 (and ::/1 and 8000::/1). They are more specific than the default route of the network, so they win
//     without that route being touched or removed, and they are less specific than every other route of the main
//     table: the local network, the routes of other tunnels and the host routes of the system keep winning, which
//     is how the local network stays reachable (and is then let through or refused by the kill switch, as on Linux).
//     Taking the exit away deletes exactly these four routes and nothing else.
//   - the service's own sockets (the transport to the exit and the peers, the control plane, the relays, the
//     resolver of the service) are tied to the real network interface (pkg/sockmark: IP_UNICAST_IF, IP_BOUND_IF),
//     which makes the system look their route up on that interface alone. The alternative is a host route per peer
//     through the real gateway; it needs every address a peer, a relay or the control plane may have, now and later
//     (ADR 0044 learns them while the tunnel runs), and any address missed is a tunnel that carries its own packets.
//     The interface is found before the routes go in and watched while the exit is on, so a change of network
//     (Wi-Fi to Ethernet) is followed.
//
// Everything is the service's own: it is installed once and removed once, and Remove is also what the service runs
// at its start after a crash (the routes vanish with the interface on both systems, but a route that survived is
// deleted all the same).

// desktopExitRoutes puts the split default routes in place.
type desktopExitRoutes struct {
	goos     string
	iface    string
	run      func(stdin, name string, args ...string) error
	physical func(skip string) (uint32, error)
	dns      func(skip string) []string
	// scoped is macOS only: the interface and gateway of the default route, for the scoped copy of it.
	scoped func() (string, string, error)
	watch  time.Duration

	mu          sync.Mutex
	stop        chan struct{}
	prevRslv    *net.Resolver
	scopedAdded []string // the arguments of the scoped default route this install added, to delete it again
}

func newDesktopExitRoutes(goos, iface string, run func(stdin, name string, args ...string) error, physical func(skip string) (uint32, error)) *desktopExitRoutes {
	return &desktopExitRoutes{goos: goos, iface: iface, run: run, physical: physical, dns: physicalDNS, scoped: scopedDefault, watch: 5 * time.Second}
}

var splitV4 = []string{"0.0.0.0/1", "128.0.0.0/1"}
var splitV6 = []string{"::/1", "8000::/1"}

// routeCommand is one route command of the host.
func (x *desktopExitRoutes) routeCommand(add bool, prefix string) (string, []string) {
	v6 := strings.Contains(prefix, ":")
	if x.goos == "windows" {
		fam, hop := "ipv4", "0.0.0.0"
		if v6 {
			fam, hop = "ipv6", "::"
		}
		verb := "delete"
		if add {
			verb = "add"
		}
		args := []string{"interface", fam, verb, "route", "prefix=" + prefix, "interface=" + x.iface, "nexthop=" + hop}
		if add {
			// Metric 1 on an adapter whose own metric is 0: it wins over any route of the same length, and the
			// route is never written to the registry (store=active), so a crash cannot leave it for the next boot.
			args = append(args, "metric=1", "store=active")
		}
		return "netsh", args
	}
	verb := "delete"
	if add {
		verb = "add"
	}
	args := []string{"-n", verb}
	if v6 {
		args = append(args, "-inet6")
	}
	return "/sbin/route", append(args, "-net", prefix, "-interface", x.iface)
}

func (x *desktopExitRoutes) prefixes() []string {
	return append(append([]string{}, splitV4...), splitV6...)
}

// Install ties the service's sockets to the real interface, then puts the routes in. A failure takes back what
// was done and is an error: an exit whose routes are not there would send its traffic the open way, and routes
// without the sockets tied would send the service's own packets into the tunnel they carry.
func (x *desktopExitRoutes) Install() error {
	x.mu.Lock()
	defer x.mu.Unlock()
	x.stopWatchLocked()
	idx, err := x.physical(x.iface)
	if err != nil {
		return fmt.Errorf("routing everything into the tunnel: no real network interface to keep the service on: %w", err)
	}
	if err := x.addScopedDefault(); err != nil {
		return fmt.Errorf("routing everything into the tunnel: %w", err)
	}
	sockmark.SetBoundInterface(idx)
	x.useRealResolvers()
	for _, p := range x.prefixes() {
		name, args := x.routeCommand(true, p)
		if err := x.run("", name, args...); err != nil && !strings.Contains(strings.ToLower(err.Error()), "exist") {
			x.removeLocked()
			return fmt.Errorf("routing everything into the tunnel: %w", err)
		}
	}
	if x.watch > 0 {
		x.stop = make(chan struct{})
		go x.follow(idx, x.stop)
	}
	return nil
}

// follow re-reads the real interface and ties the service to the new one when it changes.
func (x *desktopExitRoutes) follow(idx uint32, stop chan struct{}) {
	t := time.NewTicker(x.watch)
	defer t.Stop()
	for {
		select {
		case <-stop:
			return
		case <-t.C:
			if n, err := x.physical(x.iface); err == nil && n != 0 && n != idx {
				idx = n
				sockmark.SetBoundInterface(n)
			}
		}
	}
}

func (x *desktopExitRoutes) stopWatchLocked() {
	if x.stop != nil {
		close(x.stop)
		x.stop = nil
	}
}

// Remove deletes exactly what Install added and unties the sockets. What is not there is not an error.
func (x *desktopExitRoutes) Remove() error {
	x.mu.Lock()
	defer x.mu.Unlock()
	x.stopWatchLocked()
	return x.removeLocked()
}

func (x *desktopExitRoutes) removeLocked() error {
	for _, p := range x.prefixes() {
		name, args := x.routeCommand(false, p)
		_ = x.run("", name, args...)
	}
	sockmark.SetBoundInterface(0)
	x.restoreResolver()
	x.removeScopedDefault()
	return nil
}

// addScopedDefault gives macOS the default route a socket tied to the real interface is looked up by: the same
// gateway on the same interface, scoped to it. It is the one route besides the four that the exit adds, and
// Remove deletes it again unless it was already there.
func (x *desktopExitRoutes) addScopedDefault() error {
	if x.goos != "darwin" || x.scoped == nil {
		return nil
	}
	iface, gw, err := x.scoped()
	if err != nil {
		return err
	}
	if err := x.run("", "/sbin/route", "-n", "add", "-ifscope", iface, "default", gw); err != nil {
		if strings.Contains(strings.ToLower(err.Error()), "exist") {
			return nil
		}
		return err
	}
	x.scopedAdded = []string{iface, gw}
	return nil
}

func (x *desktopExitRoutes) removeScopedDefault() {
	if len(x.scopedAdded) == 2 {
		_ = x.run("", "/sbin/route", "-n", "delete", "-ifscope", x.scopedAdded[0], "default", x.scopedAdded[1])
		x.scopedAdded = nil
	}
}

// useRealResolvers makes the service's own name lookups (the control plane's and the relays' names) go to the
// network's DNS servers as they are now, from sockets tied to the real interface, for as long as the exit is on.
// The system's resolver is pointed at the exit then, and a service that could not resolve the console's name while
// the exit is down could not choose another exit either.
func (x *desktopExitRoutes) useRealResolvers() {
	if x.dns == nil {
		return
	}
	servers := x.dns(x.iface)
	if len(servers) == 0 {
		return
	}
	if x.prevRslv == nil {
		x.prevRslv = net.DefaultResolver
	}
	net.DefaultResolver = &net.Resolver{
		PreferGo: true,
		// The address Go passes is the one of its own configuration (loopback on Windows, what resolv.conf
		// says on macOS); the real servers are tried instead, one after the other.
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			var err error
			for _, s := range servers {
				var c net.Conn
				if c, err = sockmark.Dialer().DialContext(ctx, network, net.JoinHostPort(s, "53")); err == nil {
					return c, nil
				}
			}
			return nil, err
		},
	}
}

func (x *desktopExitRoutes) restoreResolver() {
	if x.prevRslv != nil {
		net.DefaultResolver = x.prevRslv
		x.prevRslv = nil
	}
}
