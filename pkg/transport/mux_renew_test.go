package transport

import (
	"strings"
	"testing"
	"time"

	"golang.zx2c4.com/wireguard/conn"
)

// WireGuard renews a session while the old one still carries data. Two nodes that reach each other only through a relay
// try their direct path first, where the initiation is lost; the data that kept arriving over the relay was taken for
// its answer and withdrew the copy meant for the relay. No renewal arrived until the old session had run out, so the
// connection stood still for a moment every three minutes.
func TestDataOnTheOldSessionDoesNotAnswerARenewal(t *testing.T) {
	m := NewMux(Config{Relays: []Relay{{Region: "derp-a"}}}, []string{UDP, DERP}, WithStagger(40*time.Millisecond))
	udp, derp := &fakeTransport{}, &fakeTransport{} // the direct path takes the packet and loses it
	m.open[UDP], m.open[DERP] = udp, derp
	std := conn.NewStdNetBind()
	udpEP, _ := std.ParseEndpoint("10.0.0.2:51820")
	derpEP, _ := std.ParseEndpoint("10.0.0.3:8443")
	key := strings.Repeat("0a", 32)
	ps := &peerState{key: key, paths: []candidate{
		{tr: UDP, addr: udpEP.DstToString(), ep: udpEP},
		{tr: DERP, addr: derpEP.DstToString(), ep: derpEP},
	}}
	m.peers.byKey[key] = ps
	relay := "derp://" + derpEP.DstToString()

	if err := m.Send([][]byte{wirePacket(msgInitiation, sizeInitiation)}, newPeerLevel(ps)); err != nil {
		t.Fatal(err)
	}
	if !m.ConfirmAuthenticated(key, relay) {
		t.Fatal("the relay was not confirmed")
	}
	for deadline := time.Now().Add(2 * time.Second); derp.count() == 0; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("data on the old session withdrew the renewal from the relay (direct sends: %d)", udp.count())
		}
	}
}

// A completed handshake does end the race: the copies for the later paths are withdrawn, and the next one starts again
// with the first path.
func TestACompletedHandshakeWithdrawsTheOtherCopies(t *testing.T) {
	m := NewMux(Config{}, []string{UDP, DERP})
	waiting := &trackingTimer{}
	key := strings.Repeat("0a", 32)
	ps := &peerState{key: key, fails: 1, attempt: &attempt{index: 7, timers: []timer{waiting}}}
	m.peers.byKey[key] = ps
	m.ConfirmHandshake("not hex")
	m.ConfirmHandshake(key)
	if !ps.attempt.answered || !waiting.stopped || ps.fails != 0 {
		t.Fatalf("answered %v, withdrawn %v, fails %d", ps.attempt.answered, waiting.stopped, ps.fails)
	}
	m.later(ps, ps.attempt, time.Hour, candidate{tr: UDP})
	if n := len(ps.attempt.timers); n != 0 {
		t.Fatalf("an answered initiation was scheduled again %d times", n)
	}
}
