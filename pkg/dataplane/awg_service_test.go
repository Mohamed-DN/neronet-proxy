//go:build awg

package dataplane

import "testing"

func TestAWGDeviceOpensServicesAndPages(t *testing.T) {
	checkServices(t, awgClientAddr, func(g *testNode) ([]Peer, dialFunc) {
		tnet, phone := newAWGStackClient(t, g, testAWG3Params())
		return []Peer{phone}, tnet.DialContext
	})
}
