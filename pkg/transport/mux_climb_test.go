package transport

import (
	"testing"
	"time"

	"golang.zx2c4.com/wireguard/conn"
)

// climbLab is a Mux with one peer that has a UDP and a relay path, and a clock the test moves.
type climbLab struct {
	*Mux
	udp, derp     *fakeTransport
	udpEP, derpEP conn.Endpoint
	ps            *peerState
	at            time.Time
}

func newClimbLab(t *testing.T, opts ...Option) *climbLab {
	t.Helper()
	l := &climbLab{udp: &fakeTransport{}, derp: &fakeTransport{}, at: time.Now()}
	l.Mux = NewMux(Config{Relays: []Relay{{Region: "derp-a"}}}, []string{UDP, DERP}, opts...)
	l.now = func() time.Time { return l.at }
	l.open[UDP], l.open[DERP] = l.udp, l.derp
	std := conn.NewStdNetBind()
	l.udpEP, _ = std.ParseEndpoint("10.0.0.2:51820")
	l.derpEP, _ = std.ParseEndpoint("10.0.0.3:8443")
	l.ps = &peerState{key: "peer", paths: []candidate{
		{tr: UDP, addr: l.udpEP.DstToString(), ep: l.udpEP},
		{tr: DERP, addr: l.derpEP.DstToString(), ep: l.derpEP},
	}}
	l.peers.byKey["peer"] = l.ps
	return l
}

// from is the endpoint WireGuard holds after authenticating a packet that came over a path just now.
func (l *climbLab) from(tr string) *endpoint {
	inner := l.udpEP
	if tr == DERP {
		inner = l.derpEP
	}
	ep := newConcrete(tr, inner)
	ep.arrived = l.at
	ep.peer.Store(l.ps)
	l.ps.mu.Lock()
	l.ps.lastAuthenticated = time.Now()
	l.ps.mu.Unlock()
	return ep
}

func (l *climbLab) send(t *testing.T, ep *endpoint, n int) (udp, derp int) {
	t.Helper()
	u, d := l.udp.count(), l.derp.count()
	for range n {
		if err := l.Send([][]byte{wirePacket(msgData, 1000)}, ep); err != nil {
			t.Fatal(err)
		}
	}
	return l.udp.count() - u, l.derp.count() - d
}

// An idle tunnel sends keepalives and gets no answer to them. The order of paths must not turn over it: with it, every
// second keepalive went to the relay first and moved the peer there.
func TestUnansweredKeepalivesDoNotTurnTheOrder(t *testing.T) {
	l := newClimbLab(t, WithStagger(time.Millisecond))
	ep := newConcrete(UDP, l.udpEP)
	ep.peer.Store(l.ps)
	race := func(packet []byte) {
		if err := l.Send([][]byte{packet}, ep); err != nil {
			t.Fatal(err)
		}
		deadline := time.Now().Add(2 * time.Second)
		for {
			l.ps.mu.Lock()
			racing := l.ps.dataRacing
			l.ps.mu.Unlock()
			if !racing {
				return
			}
			if time.Now().After(deadline) {
				t.Fatal("the race never ended")
			}
			time.Sleep(time.Millisecond)
		}
	}
	race(wirePacket(msgData, sizeKeepalive))
	if first := l.candidates(l.ps, nil)[0].tr; first != UDP {
		t.Fatalf("after an unanswered keepalive %s goes first", first)
	}
	race(wirePacket(msgData, 1000))
	if first := l.candidates(l.ps, nil)[0].tr; first != DERP {
		t.Fatalf("after unanswered data %s goes first", first)
	}
}

func TestABusyRelayedTunnelTriesTheBetterPath(t *testing.T) {
	l := newClimbLab(t)
	if udp, derp := l.send(t, l.from(DERP), 1000); udp != climbPackets || derp != 1000 {
		t.Fatalf("first burst: %d over UDP, %d over the relay", udp, derp)
	}
	l.at = l.at.Add(climbEvery / 2)
	if udp, _ := l.send(t, l.from(DERP), 1000); udp != 0 {
		t.Fatalf("%d packets over UDP between two bursts", udp)
	}
	// Bursts that change nothing come further and further apart.
	bursts := 0
	for range 600 {
		l.at = l.at.Add(time.Second)
		if udp, derp := l.send(t, l.from(DERP), 200); derp != 200 {
			t.Fatal("a packet did not go over the path the peer is on")
		} else if udp > 0 {
			bursts++
		}
	}
	if bursts < 6 || bursts > 12 {
		t.Fatalf("%d bursts in ten minutes", bursts)
	}
}

func TestStragglersFromTheRelayDoNotUndoTheMove(t *testing.T) {
	l := newClimbLab(t)
	l.send(t, l.from(DERP), 1000)
	if udp, derp := l.send(t, l.from(UDP), 10); udp != 10 || derp != 0 {
		t.Fatalf("on UDP: %d over UDP, %d over the relay", udp, derp)
	}
	l.at = l.at.Add(freshPath / 2)
	straggler := l.from(DERP)
	if udp, derp := l.send(t, straggler, 1000); udp != 1000 || derp != 1000 {
		t.Fatalf("after a straggler: %d over UDP, %d over the relay", udp, derp)
	}
	l.at = l.at.Add(freshPath)
	if udp, derp := l.send(t, l.from(DERP), 1000); udp > climbPackets || derp != 1000 {
		t.Fatalf("UDP went quiet: %d over UDP, %d over the relay", udp, derp)
	}
}

func TestAWithdrawnBetterPathCarriesNothing(t *testing.T) {
	l := newClimbLab(t)
	l.send(t, l.from(UDP), 1)
	l.SetAllowed([]string{DERP})
	if udp, derp := l.send(t, l.from(DERP), 100); udp != 0 || derp != 100 {
		t.Fatalf("%d over a withdrawn transport, %d over the relay", udp, derp)
	}
}
