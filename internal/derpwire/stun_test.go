package derpwire

import (
	"net"
	"testing"

	"github.com/sovereign/proxy/v4/pkg/nat"
)

func question(t *testing.T, padding int) []byte {
	t.Helper()
	m, err := nat.NewSTUNBindingRequest()
	if err != nil {
		t.Fatal(err)
	}
	if padding > 0 {
		m.Attributes[nat.AttrPadding] = make([]byte, padding)
	}
	return m.Encode()
}

func TestSTUNAnswersWithTheAddressItSees(t *testing.T) {
	for _, from := range []*net.UDPAddr{
		{IP: net.IPv4(192, 0, 2, 7), Port: 41641},
		{IP: net.ParseIP("2001:db8::7"), Port: 41641},
	} {
		q := question(t, 24)
		answer := stunAnswer(q, from)
		if answer == nil || len(answer) > len(q) {
			t.Fatalf("%v: %d bytes for %d", from, len(answer), len(q))
		}
		m, err := nat.DecodeSTUN(answer)
		if err != nil {
			t.Fatal(err)
		}
		if got, err := m.GetXORMappedAddress(); err != nil || !got.IP.Equal(from.IP) || got.Port != from.Port {
			t.Fatalf("%v answered as %v, %v", from, got, err)
		}
	}
}

func TestSTUNNeverSendsMoreThanItReceived(t *testing.T) {
	from := &net.UDPAddr{IP: net.IPv4(192, 0, 2, 7), Port: 1}
	answer := stunAnswer(question(t, 24), from)
	for name, q := range map[string][]byte{
		"unpadded": question(t, 0), "an answer": answer, "WireGuard": {1, 0, 0, 0}, "empty": nil, "cut": question(t, 24)[:30],
	} {
		if got := stunAnswer(q, from); got != nil {
			t.Errorf("%s: %d bytes for %d", name, len(got), len(q))
		}
	}
}
