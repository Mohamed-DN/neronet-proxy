//go:build linux && !android

package portmap

import (
	"encoding/binary"
	"fmt"
	"net/netip"
	"slices"
	"strings"
	"testing"
)

func TestTheDefaultRoutesOfLinux(t *testing.T) {
	number := func(s string) string {
		b := netip.MustParseAddr(s).As4()
		return fmt.Sprintf("%08X", binary.NativeEndian.Uint32(b[:]))
	}
	line := func(name, to, by, metric, mask string) string {
		return strings.Join([]string{name, number(to), number(by), "0003", "0", "0", metric, number(mask), "0", "0", "0"}, "\t") + "\n"
	}
	table := "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n" +
		line("wlan0", "0.0.0.0", "192.168.7.1", "600", "0.0.0.0") +
		line("eth0", "0.0.0.0", "192.168.1.1", "100", "0.0.0.0") +
		line("tun0", "0.0.0.0", "10.0.0.1", "0", "128.0.0.0") +
		line("eth0", "192.168.1.0", "0.0.0.0", "100", "255.255.255.0") +
		line("ppp0", "0.0.0.0", "0.0.0.0", "0", "0.0.0.0") +
		line("gone0", "0.0.0.0", "192.168.9.1", "0", "0.0.0.0") + "short line\n"
	own := map[string]string{"wlan0": "192.168.7.20", "eth0": "192.168.1.20", "tun0": "10.0.0.2", "ppp0": "10.9.9.9"}
	got := routesIn(strings.NewReader(table), func(name string) (netip.Addr, bool) {
		a, err := netip.ParseAddr(own[name])
		return a, err == nil
	})
	want := []link{
		{netip.MustParseAddr("192.168.1.1"), netip.MustParseAddr("192.168.1.20")},
		{netip.MustParseAddr("192.168.7.1"), netip.MustParseAddr("192.168.7.20")},
	}
	if !slices.Equal(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}
