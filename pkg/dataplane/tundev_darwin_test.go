//go:build darwin

package dataplane

import (
	"net/netip"
	"strings"
	"testing"
)

func TestUtunIsConfiguredWithTheMeshPrefixOnly(t *testing.T) {
	addrs := []netip.Prefix{netip.MustParsePrefix("100.64.0.4/10"), netip.MustParsePrefix("fd00:6e65:726f::4/48")}
	var all []string
	for _, c := range ifconfigCommands("utun233", addrs, 1420) {
		all = append(all, strings.Join(c, " "))
	}
	for _, c := range routeCommands("utun233", addrs) {
		all = append(all, strings.Join(c, " "))
	}
	want := []string{
		"/sbin/ifconfig utun233 inet 100.64.0.4 100.64.0.4 netmask 255.192.0.0 alias",
		"/sbin/ifconfig utun233 inet6 fd00:6e65:726f::4 prefixlen 48 alias",
		"/sbin/ifconfig utun233 mtu 1420 up",
		"/sbin/route -n add -net 100.64.0.0/10 -interface utun233",
		"/sbin/route -n add -inet6 -net fd00:6e65:726f::/48 -interface utun233",
	}
	if strings.Join(all, "|") != strings.Join(want, "|") {
		t.Errorf("commands:\n%s", strings.Join(all, "\n"))
	}
	for _, c := range all {
		if strings.Contains(c, "default") || strings.Contains(c, "0.0.0.0/0") {
			t.Errorf("a default route: %s", c)
		}
	}
}
