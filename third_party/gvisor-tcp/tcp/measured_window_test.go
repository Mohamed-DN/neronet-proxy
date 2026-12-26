// Not part of gVisor: added for NeroNet, see ../PATCHES.md.

package tcp_test

import (
	"net/netip"
	"testing"
	"time"

	"gvisor.dev/gvisor/pkg/tcpip"
	"gvisor.dev/gvisor/pkg/tcpip/checksum"
	"gvisor.dev/gvisor/pkg/tcpip/header"

	"github.com/sovereign/proxy/v4/third_party/wireguard-netstack"
)

// The window stays at two packets or more when a queue is emptied, also while no round trip was measured since a timeout.
func TestMeasuredWindowAfterTwoTimeouts(t *testing.T) {
	if testing.Short() {
		t.Skip("takes some seconds")
	}
	t.Parallel()
	a, b := netip.MustParseAddr("100.64.0.1"), netip.MustParseAddr("100.64.0.2")
	dev, n, err := netstack.CreateNetTUN([]netip.Addr{a}, nil, mtu)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = dev.Close() })
	in, err := n.ListenTCPAddrPort(netip.AddrPortFrom(a, 80))
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		if c, err := in.Accept(); err == nil {
			_, _ = c.Write(make([]byte, 1<<20))
		}
	}()

	sent := make(chan header.TCP, 1000)
	go func() {
		for {
			buf, size := make([]byte, mtu+16), make([]int, 1)
			if _, err := dev.Read([][]byte{buf}, size, 16); err != nil {
				return
			}
			sent <- header.TCP(header.IPv4(buf[16 : 16+size[0]]).Payload())
		}
	}()
	// answer sends a segment without data. It never has a timestamp.
	answer := func(flags header.TCPFlags, seq, ack uint32) {
		t.Helper()
		const size = header.IPv4MinimumSize + header.TCPMinimumSize
		buf := make([]byte, 16+size)
		ip := header.IPv4(buf[16:])
		from, to := tcpip.AddrFrom4(b.As4()), tcpip.AddrFrom4(a.As4())
		ip.Encode(&header.IPv4Fields{TotalLength: size, TTL: 64, Protocol: uint8(header.TCPProtocolNumber), SrcAddr: from, DstAddr: to})
		ip.SetChecksum(^ip.CalculateChecksum())
		segment := header.TCP(ip.Payload())
		segment.Encode(&header.TCPFields{SrcPort: 4000, DstPort: 80, SeqNum: seq, AckNum: ack,
			DataOffset: header.TCPMinimumSize, Flags: flags, WindowSize: 65535})
		pseudo := header.PseudoHeaderChecksum(header.TCPProtocolNumber, from, to, header.TCPMinimumSize)
		segment.SetChecksum(^checksum.Checksum(segment, pseudo))
		if _, err := dev.Write([][]byte{buf}, 16); err != nil {
			t.Fatal(err)
		}
	}
	// next waits until data beginning at seq was sent for the given time, and gives its end.
	next := func(seq uint32, times int) uint32 {
		t.Helper()
		for limit := time.After(20 * time.Second); ; {
			select {
			case s := <-sent:
				if s.SequenceNumber() != seq || len(s.Payload()) == 0 {
					continue
				}
				if times--; times == 0 {
					return seq + uint32(len(s.Payload()))
				}
			case <-limit:
				t.Fatal("not sent")
			}
		}
	}

	answer(header.TCPFlagSyn, 1000, 0)
	acked := (<-sent).SequenceNumber() + 1
	answer(header.TCPFlagAck, 1001, acked)
	acked = next(acked, 2) // sent again after a timeout
	answer(header.TCPFlagAck, 1001, acked)
	acked = next(acked, 2)              // and after another
	time.Sleep(3500 * time.Millisecond) // longer than a queue may stand
	answer(header.TCPFlagAck, 1001, acked)
	next(acked, 1)
}
