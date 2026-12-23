package homenet

import (
	"net/netip"
	"testing"
)

func TestTheNetworkOfAnAddress(t *testing.T) {
	mine := []netip.Prefix{netip.MustParsePrefix("192.168.1.20/24"), netip.MustParsePrefix("10.1.2.3/8"), netip.MustParsePrefix("172.20.0.5/8"), netip.MustParsePrefix("203.0.113.9/24")}
	for address, want := range map[string]string{
		"192.168.1.20": "192.168.1.0/24", "10.1.2.3": "10.0.0.0/8", "172.20.0.5": "172.16.0.0/12", "203.0.113.9": "", "192.168.9.9": "", "": "",
	} {
		if got := Of(address, mine); got != want {
			t.Errorf("%q: %q, want %q", address, got, want)
		}
	}
}
