package portmap

import (
	"cmp"
	"errors"
	"net/netip"
	"slices"
	"unsafe"

	"golang.org/x/sys/windows"
)

func defaultRoutes() ([]link, error) {
	const flags = windows.GAA_FLAG_INCLUDE_GATEWAYS | windows.GAA_FLAG_SKIP_ANYCAST | windows.GAA_FLAG_SKIP_MULTICAST | windows.GAA_FLAG_SKIP_DNS_SERVER
	size := uint32(16 << 10)
	var buf []byte
	for range 4 {
		buf = make([]byte, size)
		err := windows.GetAdaptersAddresses(windows.AF_INET, flags, 0, (*windows.IpAdapterAddresses)(unsafe.Pointer(&buf[0])), &size)
		if err == nil {
			break
		}
		if !errors.Is(err, windows.ERROR_BUFFER_OVERFLOW) {
			return nil, err
		}
		buf = nil
	}
	if buf == nil {
		return nil, windows.ERROR_BUFFER_OVERFLOW
	}
	type route struct {
		link
		metric uint32
	}
	var found []route
	for a := (*windows.IpAdapterAddresses)(unsafe.Pointer(&buf[0])); a != nil; a = a.Next {
		if a.OperStatus != windows.IfOperStatusUp || a.FirstUnicastAddress == nil || a.FirstGatewayAddress == nil {
			continue
		}
		self, ok := netip.AddrFromSlice(a.FirstUnicastAddress.Address.IP().To4())
		router, ok2 := netip.AddrFromSlice(a.FirstGatewayAddress.Address.IP().To4())
		if ok && ok2 {
			found = append(found, route{link{router, self}, a.Ipv4Metric})
		}
	}
	slices.SortStableFunc(found, func(a, b route) int { return cmp.Compare(a.metric, b.metric) })
	out := make([]link, len(found))
	for i, r := range found {
		out[i] = r.link
	}
	return out, nil
}
