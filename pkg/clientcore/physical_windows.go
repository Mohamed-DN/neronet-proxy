//go:build windows

package clientcore

import (
	"errors"
	"net/netip"
	"unsafe"

	"golang.org/x/sys/windows"
)

// physicalInterface is the index of the interface the computer reaches the network by: the interface that is up,
// has a gateway, is not a loopback or a tunnel and is not the tunnel of the app, with the lowest IPv4 metric. It is
// read before the exit's routes go in and afterwards with those routes present, so the routes of the tunnel are
// never what it finds: they are on skip's adapter, which is passed over.
func physicalInterface(skip string) (uint32, error) {
	size := uint32(15000)
	var buf []byte
	var aa *windows.IpAdapterAddresses
	for i := 0; i < 4; i++ {
		buf = make([]byte, size)
		aa = (*windows.IpAdapterAddresses)(unsafe.Pointer(&buf[0]))
		err := windows.GetAdaptersAddresses(windows.AF_UNSPEC,
			windows.GAA_FLAG_INCLUDE_GATEWAYS|windows.GAA_FLAG_SKIP_ANYCAST|windows.GAA_FLAG_SKIP_MULTICAST|windows.GAA_FLAG_SKIP_DNS_SERVER,
			0, aa, &size)
		if err == nil {
			break
		}
		if err != windows.ERROR_BUFFER_OVERFLOW {
			return 0, err
		}
		aa = nil
	}
	if aa == nil {
		return 0, errors.New("the adapter list did not fit its buffer")
	}
	var best uint32
	bestMetric := ^uint32(0)
	for a := aa; a != nil; a = a.Next {
		if a.OperStatus != windows.IfOperStatusUp || a.FirstGatewayAddress == nil {
			continue
		}
		if a.IfType == windows.IF_TYPE_SOFTWARE_LOOPBACK || a.IfType == windows.IF_TYPE_TUNNEL {
			continue
		}
		if windows.UTF16PtrToString(a.FriendlyName) == skip {
			continue
		}
		if a.IfIndex != 0 && a.Ipv4Metric < bestMetric {
			best, bestMetric = a.IfIndex, a.Ipv4Metric
		}
	}
	if best == 0 {
		return 0, errors.New("no adapter with a gateway is up")
	}
	return best, nil
}

// physicalDNS returns the IPv4 DNS servers of the interface physicalInterface finds, as they are when it is called
// (before an exit points the system's resolver at the exit).
func physicalDNS(skip string) []string {
	idx, err := physicalInterface(skip)
	if err != nil {
		return nil
	}
	size := uint32(15000)
	for i := 0; i < 4; i++ {
		buf := make([]byte, size)
		aa := (*windows.IpAdapterAddresses)(unsafe.Pointer(&buf[0]))
		err := windows.GetAdaptersAddresses(windows.AF_INET, windows.GAA_FLAG_SKIP_ANYCAST|windows.GAA_FLAG_SKIP_MULTICAST, 0, aa, &size)
		if err == windows.ERROR_BUFFER_OVERFLOW {
			continue
		}
		if err != nil {
			return nil
		}
		var out []string
		for a := aa; a != nil; a = a.Next {
			if a.IfIndex != idx {
				continue
			}
			for d := a.FirstDnsServerAddress; d != nil; d = d.Next {
				if sa := d.Address.IP(); sa != nil {
					if ip, ok := netip.AddrFromSlice(sa); ok && ip.Is4() {
						out = append(out, ip.String())
					}
				}
			}
		}
		return out
	}
	return nil
}

func scopedDefault() (string, string, error) {
	return "", "", errors.New("scoped routes are a macOS matter")
}
