//go:build darwin

package clientcore

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os/exec"
	"strings"
	"time"
)

// physicalInterface is the index of the interface the default route of the network leaves by, read with
// `route -n get default`. The exit's routes are two halves of the address space and leave the default route in
// place, so it still names the real interface while the exit is on. skip (the tunnel) is passed over if it ever
// is the answer.
func physicalInterface(skip string) (uint32, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/sbin/route", "-n", "get", "default").CombinedOutput()
	if err != nil {
		return 0, fmt.Errorf("route -n get default: %w: %s", err, strings.TrimSpace(string(out)))
	}
	name := parseRouteInterface(string(out))
	if name == "" || name == skip {
		return 0, errors.New("the default route names no real interface")
	}
	ifc, err := net.InterfaceByName(name)
	if err != nil {
		return 0, err
	}
	return uint32(ifc.Index), nil
}

// physicalDNS returns the nameservers of the first resolver `scutil --dns` lists (the one the system asks first), as
// they are when it is called, before an exit points the services at the exit's resolver.
func physicalDNS(skip string) []string {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/usr/sbin/scutil", "--dns").CombinedOutput()
	if err != nil {
		return nil
	}
	return parseScutilDNS(string(out))
}

// scopedDefault returns the interface name and the gateway of the default route, which is what an interface-scoped
// default route needs. macOS looks a socket tied to an interface up among the routes scoped to that interface; the
// system makes a scoped copy of the default route only when it manages more than one connection, so the exit adds
// its own (and removes only the one it added) rather than counting on it.
func scopedDefault() (iface, gateway string, err error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/sbin/route", "-n", "get", "default").CombinedOutput()
	if err != nil {
		return "", "", fmt.Errorf("route -n get default: %w: %s", err, strings.TrimSpace(string(out)))
	}
	iface, gateway = parseRouteInterface(string(out)), parseRouteGateway(string(out))
	if iface == "" || gateway == "" {
		return "", "", errors.New("the default route has no gateway to scope")
	}
	return iface, gateway, nil
}
