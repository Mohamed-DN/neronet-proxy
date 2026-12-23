package dataplane

import (
	"fmt"
	"net"
	"sync"
	"testing"
	"time"
)

// crossing is a line between two nodes that lets their first handshakes cross: it holds what each sends until both have
// started one. With answered, one end's answer arrives just before the handshake it had started itself.
func crossing(t *testing.T, a, b *testNode, answered bool) string {
	t.Helper()
	c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	send := func(p []byte, to *testNode) {
		_, _ = c.WriteToUDP(p, &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: int(to.port)})
	}
	go func() {
		var fromA, fromB []byte // the first initiation of each
		buf := make([]byte, 65535)
		for {
			n, from, err := c.ReadFromUDP(buf)
			if err != nil {
				return
			}
			p := append([]byte(nil), buf[:n]...)
			to, first := b, &fromA
			if from.Port == int(b.port) {
				to, first = a, &fromB
			}
			switch {
			case p[0] == 1 && *first == nil:
				*first = p
				if fromA == nil || fromB == nil {
					continue
				}
				send(fromA, b)
				if !answered {
					send(fromB, a)
				}
			case answered && p[0] == 2 && to == a && fromB != nil:
				send(p, a)
				send(fromB, a)
				answered = false
			default:
				send(p, to)
			}
		}
	}()
	return c.LocalAddr().String()
}

// Two nodes learn of each other from the same netmap and start a handshake in the same moment. Each then drops its own
// to answer the other's, which used to leave them without a session for five seconds, and with the engine before this
// one could leave one direction silent for most of a minute.
func TestHandshakesThatCrossDoNotDelayTheTunnel(t *testing.T) {
	for _, hybrid := range []bool{false, true} {
		for _, answered := range []bool{false, true} {
			t.Run(fmt.Sprintf("hybrid %v answered %v", hybrid, answered), func(t *testing.T) {
				var wg sync.WaitGroup
				for range 8 {
					a, b := newTestNode(t, "100.64.0.1/10", nil), newTestNode(t, "100.64.0.2/10", nil)
					line := crossing(t, a, b, answered)
					for _, n := range []*testNode{a, b} {
						listenEcho(t, n.dev, 9999)
					}
					start := time.Now()
					for node, peer := range map[*testNode]*testNode{a: b, b: a} {
						p := peer.peerEntry()
						p.Endpoint, p.Hybrid, p.PersistentKeepalive = line, hybrid, 25
						if err := node.dev.SetPeers([]Peer{p}); err != nil {
							t.Fatal(err)
						}
					}
					for node, to := range map[*testNode]string{a: "100.64.0.2:9999", b: "100.64.0.1:9999"} {
						wg.Go(func() {
							if err := echoOnce(t, node.dev, to, 15*time.Second); err != nil {
								t.Error(err)
							} else if took := time.Since(start); took > 3*time.Second {
								t.Errorf("%s answered after %v", to, took)
							}
						})
					}
				}
				wg.Wait()
			})
		}
	}
}
