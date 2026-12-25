package meshnode

import (
	"context"
	"errors"
	"log"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"
)

const (
	alsoPortCallers = 256
	alsoPortIdle    = 3 * time.Minute // longer than WireGuard keeps a silent session's keys in use
)

// serveAlsoPort takes WireGuard packets on a second UDP port and hands them to the node's own. The gateway's container
// listens on another port than it used to, and the tunnel commands on people's laptops name the old one
// (docs/en/strict-networks.md). It decides nothing: WireGuard knows its callers by their keys. Each caller gets a
// socket of its own towards the node, so that answers find the way back.
func serveAlsoPort(ctx context.Context, also, own uint16) error {
	in, err := net.ListenUDP("udp", &net.UDPAddr{Port: int(also)})
	if err != nil {
		return err
	}
	roomyQueues(in)
	go forwardUDP(ctx, in, netip.AddrPortFrom(netip.AddrFrom4([4]byte{127, 0, 0, 1}), own), alsoPortCallers, alsoPortIdle)
	return nil
}

// queueBytes is the room a UDP socket needs between two looks at it. The system's own default, about 208 KiB on Linux,
// holds some 90 full packets, and a phone that reads a file gets more than that at once. Much more room than this would
// not carry more, only let packets wait longer.
const queueBytes = 1 << 20

// roomyQueues asks for that room. The system gives what net.core.rmem_max allows.
func roomyQueues(c *net.UDPConn) {
	_ = c.SetReadBuffer(queueBytes)
	_ = c.SetWriteBuffer(queueBytes)
}

type alsoPortCaller struct {
	out      *net.UDPConn
	last     atomic.Int64
	answered atomic.Bool // the node sent something back, which it does only for WireGuard packets it knows
}

func forwardUDP(ctx context.Context, in *net.UDPConn, to netip.AddrPort, limit int, idle time.Duration) {
	var mu sync.Mutex
	callers := map[netip.AddrPort]*alsoPortCaller{}
	stop := context.AfterFunc(ctx, func() { in.Close() })
	defer func() {
		stop()
		in.Close()
		mu.Lock()
		defer mu.Unlock()
		for _, c := range callers {
			c.out.Close()
		}
	}()

	buf := make([]byte, 65535)
	for {
		n, from, err := in.ReadFromUDPAddrPort(buf)
		if errors.Is(err, net.ErrClosed) {
			return
		}
		if err != nil {
			continue
		}
		mu.Lock()
		c := callers[from]
		room := c != nil || len(callers) < limit || dropUnanswered(callers)
		mu.Unlock()
		if !room {
			continue
		}
		if c == nil {
			out, err := net.DialUDP("udp", nil, net.UDPAddrFromAddrPort(to))
			if err != nil {
				log.Printf("[SOVEREIGN-NODE] Second WireGuard port: %v", err)
				continue
			}
			roomyQueues(out)
			added := &alsoPortCaller{out: out}
			c = added
			mu.Lock()
			callers[from] = c
			mu.Unlock()
			go func() {
				defer func() {
					mu.Lock()
					if callers[from] == added {
						delete(callers, from)
					}
					mu.Unlock()
					out.Close()
				}()
				added.answer(in, from, idle)
			}()
		}
		c.last.Store(time.Now().UnixNano())
		_, _ = c.out.Write(buf[:n])
	}
}

// dropUnanswered makes room by giving up one caller the node never answered. Otherwise anybody who may send here could
// take every place with one meaningless packet each.
func dropUnanswered(callers map[netip.AddrPort]*alsoPortCaller) bool {
	for from, c := range callers {
		if !c.answered.Load() {
			delete(callers, from)
			c.out.Close()
			return true
		}
	}
	return false
}

// answer carries what the node sends back, until the caller has been silent for idle or the socket is closed.
func (c *alsoPortCaller) answer(in *net.UDPConn, to netip.AddrPort, idle time.Duration) {
	c.last.Store(time.Now().UnixNano())
	buf := make([]byte, 65535)
	for {
		left := idle - time.Since(time.Unix(0, c.last.Load()))
		if left <= 0 {
			return
		}
		_ = c.out.SetReadDeadline(time.Now().Add(left))
		n, err := c.out.Read(buf)
		if errors.Is(err, net.ErrClosed) {
			return
		}
		if err == nil {
			c.answered.Store(true)
			_, _ = in.WriteToUDPAddrPort(buf[:n], to)
		} else if ne := net.Error(nil); !errors.As(err, &ne) || !ne.Timeout() {
			// Nobody listens on the node's port for a moment, as while it opens it again.
			time.Sleep(100 * time.Millisecond)
		}
	}
}
