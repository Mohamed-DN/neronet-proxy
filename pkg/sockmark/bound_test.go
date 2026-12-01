package sockmark

import "testing"

func TestLoopbackAndUnspecifiedAreTheOnlyAddressesTiedOrNot(t *testing.T) {
	if !isLocalDestination("127.0.0.1") || !isLocalDestination("::1") {
		t.Error("loopback is local: a socket to it is never tied to an interface")
	}
	if isLocalDestination("0.0.0.0") || isLocalDestination("::") {
		t.Error("the unspecified address is a socket that listens everywhere, and has to be tied")
	}
	if isLocalDestination("not an address") || isLocalDestination("198.51.100.7") {
		t.Error("a remote address is not local")
	}
}

func TestSocketOptionsFollowTheFamilyOfTheAddress(t *testing.T) {
	cases := []struct {
		network, host string
		v4, v6        bool
	}{
		{"tcp4", "203.0.113.5", true, false},
		{"udp6", "2001:db8::1", false, true},
		{"tcp", "203.0.113.5", true, false},
		{"tcp", "2001:db8::1", false, true},
		{"udp", "0.0.0.0", true, true},
		{"udp", "", true, true},
	}
	for _, c := range cases {
		if v4, v6 := wantFamilies(c.network, c.host); v4 != c.v4 || v6 != c.v6 {
			t.Errorf("%s %q: got %v/%v, want %v/%v", c.network, c.host, v4, v6, c.v4, c.v6)
		}
	}
}

func TestNoInterfaceInForceTiesNothing(t *testing.T) {
	SetBoundInterface(0)
	if BoundInterface() != 0 {
		t.Fatal("interface in force")
	}
	if err := controlBound("tcp4", "203.0.113.5:443", nil); err != nil {
		t.Errorf("with no interface in force a socket must be left alone: %v", err)
	}
}
