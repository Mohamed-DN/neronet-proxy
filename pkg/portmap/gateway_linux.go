//go:build linux && !android

package portmap

import (
	"bufio"
	"cmp"
	"encoding/binary"
	"encoding/hex"
	"io"
	"net"
	"net/netip"
	"os"
	"slices"
	"strconv"
	"strings"
)

func defaultRoutes() ([]link, error) {
	f, err := os.Open("/proc/net/route")
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return routesIn(f, func(name string) (netip.Addr, bool) {
		i, err := net.InterfaceByName(name)
		if err != nil {
			return netip.Addr{}, false
		}
		addrs, _ := i.Addrs()
		return address(addrs)
	}), nil
}

// routesIn reads the default routes of /proc/net/route, the preferred one first.
func routesIn(table io.Reader, own func(name string) (netip.Addr, bool)) []link {
	type route struct {
		link
		metric int
	}
	var found []route
	for lines := bufio.NewScanner(table); lines.Scan(); {
		// Iface Destination Gateway Flags RefCnt Use Metric Mask ...
		f := strings.Fields(lines.Text())
		if len(f) < 8 || f[1] != "00000000" || f[7] != "00000000" {
			continue
		}
		raw, err := hex.DecodeString(f[2])
		if err != nil || len(raw) != 4 {
			continue
		}
		// The kernel prints the address as a number of this machine's byte order.
		var router [4]byte
		binary.NativeEndian.PutUint32(router[:], binary.BigEndian.Uint32(raw))
		metric, _ := strconv.Atoi(f[6])
		if self, ok := own(f[0]); ok && router != [4]byte{} {
			found = append(found, route{link{netip.AddrFrom4(router), self}, metric})
		}
	}
	slices.SortStableFunc(found, func(a, b route) int { return cmp.Compare(a.metric, b.metric) })
	out := make([]link, len(found))
	for i, r := range found {
		out[i] = r.link
	}
	return out
}
