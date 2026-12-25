// Not part of gVisor: added for NeroNet, see ../PATCHES.md.

package tcp_test

import (
	"io"
	"math/rand"
	"net/netip"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.zx2c4.com/wireguard/tun"

	"github.com/sovereign/proxy/v4/third_party/gvisor-tcp/tcp"
	"github.com/sovereign/proxy/v4/third_party/wireguard-netstack"
)

const (
	mtu         = 1280
	pathChanges = 3 * time.Second
)

// line is one direction of a slow line with a queue in front of it. It loses packets when the queue is full, and one in
// oneIn besides.
type line struct {
	rate  float64 // bits per second
	delay time.Duration
	queue time.Duration
	oneIn int
	later time.Duration // the delay from pathChanges on, 0 when it stays
	dark  time.Duration // loses everything for so long, a second after the start
}

type packet struct {
	at   time.Time
	data []byte
}

func (l line) carry(from, to tun.Device, full *atomic.Int64) {
	packets := make(chan packet, 1<<16)
	go func() {
		defer close(packets)
		lose := rand.New(rand.NewSource(1))
		var free time.Time  // when the line has sent all it has
		var first time.Time // when the first packet came
		for {
			buf, size := make([]byte, mtu+16), make([]int, 1)
			if _, err := from.Read([][]byte{buf}, size, 16); err != nil {
				return
			}
			now := time.Now()
			if free.Before(now) {
				free = now
			}
			if free.Sub(now) > l.queue {
				full.Add(1)
				continue
			}
			if first.IsZero() {
				first = now
			}
			if gone := now.Sub(first) - time.Second; gone > 0 && gone < l.dark {
				continue
			}
			if l.oneIn > 0 && lose.Intn(l.oneIn) == 0 {
				continue
			}
			free = free.Add(time.Duration(float64(size[0]*8) / l.rate * 1e9))
			delay := l.delay
			if l.later > 0 && now.Sub(first) > pathChanges {
				delay = l.later
			}
			packets <- packet{free.Add(delay), buf[:16+size[0]]}
		}
	}()
	go func() {
		for p := range packets {
			time.Sleep(time.Until(p.at))
			_, _ = to.Write([][]byte{p.data}, 16)
		}
	}()
}

// send measures how long size bytes take over the line and how many packets found its queue full. It gives up after limit.
func send(t *testing.T, control string, l line, size int64, limit time.Duration) (time.Duration, int64) {
	t.Helper()
	a, b := netip.MustParseAddr("100.64.0.1"), netip.MustParseAddr("100.64.0.2")
	devA, netA, err := netstack.CreateNetTUN([]netip.Addr{a}, nil, mtu)
	if err != nil {
		t.Fatal(err)
	}
	devB, netB, err := netstack.CreateNetTUN([]netip.Addr{b}, nil, mtu)
	if err != nil {
		t.Fatal(err)
	}
	if err := netA.SetCongestionControl(control); err != nil {
		t.Fatal(err)
	}
	var full atomic.Int64
	l.carry(devA, devB, &full)
	back := l
	back.oneIn = 0
	back.carry(devB, devA, new(atomic.Int64))
	t.Cleanup(func() { _ = devA.Close(); _ = devB.Close() })

	in, err := netA.ListenTCPAddrPort(netip.AddrPortFrom(a, 80))
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		c, err := in.Accept()
		if err != nil {
			return
		}
		_, _ = c.Write(make([]byte, size))
	}()
	c, err := netB.DialTCPAddrPort(netip.AddrPortFrom(a, 80))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	start := time.Now()
	_ = c.SetReadDeadline(start.Add(limit))
	if _, err := io.CopyN(io.Discard, c, size); err != nil {
		return limit, full.Load()
	}
	return time.Since(start), full.Load()
}

// A radio link loses a packet now and then without being full. Reno halves its window for each.
func TestMeasuredIsFasterWhereAFewPacketsAreLost(t *testing.T) {
	if testing.Short() {
		t.Skip("takes some seconds")
	}
	t.Parallel()
	l := line{rate: 40e6, delay: 25 * time.Millisecond, queue: 100 * time.Millisecond, oneIn: 300}
	const size, limit = 6 << 20, 20 * time.Second
	reno, _ := send(t, "reno", l, size, limit)
	measured, _ := send(t, tcp.CCMeasured, l, size, limit)
	t.Logf("6 MiB: Reno %v, measured %v", reno, measured)
	// Usually 3 s against 10.
	if measured > 6*time.Second {
		t.Error("not clearly faster")
	}
}

// Home lines and phone networks hold packets in long queues. Reno's first doubling fills one and then loses hundreds of
// packets at once, from which a transfer to a Linux receiver often did not recover for many seconds.
func TestMeasuredDoesNotOverrunALongQueue(t *testing.T) {
	if testing.Short() {
		t.Skip("takes some seconds")
	}
	t.Parallel()
	l := line{rate: 10e6, delay: 25 * time.Millisecond, queue: 200 * time.Millisecond}
	const size, limit = 4 << 20, 20 * time.Second
	_, reno := send(t, "reno", l, size, limit)
	_, measured := send(t, tcp.CCMeasured, l, size, limit)
	t.Logf("lost to the full queue: Reno %d packets, measured %d", reno, measured)
	if reno < 100 {
		t.Error("Reno does not fill the queue here, so this shows nothing")
	}
	if measured > 100 { // usually 40 against 190
		t.Error("the queue was overrun")
	}
}

// Where nothing is wrong with the line it must not be slower.
func TestMeasuredFillsAGoodLine(t *testing.T) {
	if testing.Short() {
		t.Skip("takes some seconds")
	}
	t.Parallel()
	l := line{rate: 40e6, delay: 10 * time.Millisecond, queue: 50 * time.Millisecond}
	const size, limit = 12 << 20, 30 * time.Second // 2.5 s at full speed
	reno, _ := send(t, "reno", l, size, limit)
	measured, _ := send(t, tcp.CCMeasured, l, size, limit)
	t.Logf("12 MiB: Reno %v, measured %v", reno, measured)
	if measured > 4*time.Second {
		t.Error("the line was not filled")
	}
}

// After a silence everything on its way is lost. It must neither count as still on its way nor be taken for a new loss
// with every acknowledgement: then one packet per round trip was sent for as long as the transfer lasted.
func TestATransferComesBackAfterASilence(t *testing.T) {
	if testing.Short() {
		t.Skip("takes some seconds")
	}
	for _, dark := range []time.Duration{2 * time.Second, 3 * time.Second} {
		t.Run(dark.String(), func(t *testing.T) {
			t.Parallel()
			l := line{rate: 40e6, delay: 50 * time.Millisecond, queue: 20 * time.Millisecond, dark: dark}
			took, _ := send(t, tcp.CCMeasured, l, 20<<20, 20*time.Second)
			t.Logf("20 MiB in %v", took)
			if took == 20*time.Second {
				t.Error("the transfer did not come back")
			}
		})
	}
}

// speeds runs one transfer after another, two seconds apart, and gives the mean Mbit/s of each between from and to.
func speeds(t *testing.T, l line, from, to time.Duration, controls ...string) []float64 {
	t.Helper()
	a, b := netip.MustParseAddr("100.64.0.1"), netip.MustParseAddr("100.64.0.2")
	devA, netA, err := netstack.CreateNetTUN([]netip.Addr{a}, nil, mtu)
	if err != nil {
		t.Fatal(err)
	}
	devB, netB, err := netstack.CreateNetTUN([]netip.Addr{b}, nil, mtu)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = devA.Close(); _ = devB.Close() })
	l.carry(devA, devB, new(atomic.Int64))
	back := l
	back.oneIn = 0
	back.carry(devB, devA, new(atomic.Int64))
	in, err := netB.ListenTCPAddrPort(netip.AddrPortFrom(b, 80))
	if err != nil {
		t.Fatal(err)
	}

	start := time.Now()
	got := make([]atomic.Int64, len(controls))
	for i, control := range controls {
		time.Sleep(time.Until(start.Add(time.Duration(i) * 2 * time.Second)))
		if err := netA.SetCongestionControl(control); err != nil {
			t.Fatal(err)
		}
		out, err := netA.DialTCPAddrPort(netip.AddrPortFrom(b, 80))
		if err != nil {
			t.Fatal(err)
		}
		c, err := in.Accept()
		if err != nil {
			t.Fatal(err)
		}
		go func() {
			for data := make([]byte, 1<<16); err == nil; {
				_, err = out.Write(data)
			}
		}()
		go func() {
			for data := make([]byte, 1<<16); ; {
				n, err := c.Read(data)
				if err != nil {
					return
				}
				got[i].Add(int64(n))
			}
		}()
	}
	mean := make([]float64, len(controls))
	time.Sleep(time.Until(start.Add(from)))
	for i := range got {
		mean[i] = -float64(got[i].Load())
	}
	time.Sleep(time.Until(start.Add(to)))
	for i := range got {
		mean[i] = (mean[i] + float64(got[i].Load())) * 8 / (to - from).Seconds() / 1e6
	}
	return mean
}

// A phone goes from Wi-Fi to the mobile network, or a connection from the direct path to the relay. The way is longer
// from then on, which must not be taken for a queue.
func TestMeasuredGetsUsedToALongerWay(t *testing.T) {
	if testing.Short() {
		t.Skip("takes half a minute")
	}
	for _, c := range []struct {
		name  string
		oneIn int
		least float64
	}{{"nothing lost", 0, 15}, {"one in a thousand lost", 1000, 9}} { // Reno has 19 and 6
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			l := line{rate: 20e6, delay: 10 * time.Millisecond, later: 60 * time.Millisecond, queue: 200 * time.Millisecond, oneIn: c.oneIn}
			got := speeds(t, l, 15*time.Second, 40*time.Second, tcp.CCMeasured)[0]
			t.Logf("%.1f Mbit/s of 20", got)
			if got < c.least {
				t.Error("still slow long after the change")
			}
		})
	}
}

// Beside a transfer that keeps the queue full, emptying it again and again only gives the line away.
func TestMeasuredKeepsAShare(t *testing.T) {
	if testing.Short() {
		t.Skip("takes a minute")
	}
	t.Parallel()
	l := line{rate: 20e6, delay: 25 * time.Millisecond, queue: 300 * time.Millisecond}
	got := speeds(t, l, 20*time.Second, 70*time.Second, tcp.CCMeasured, "reno")
	t.Logf("measured %.1f Mbit/s, Reno %.1f", got[0], got[1])
	if got[0] < 3.5 {
		t.Error("the share is too small")
	}
}

// The copies fit only the version of the module they were taken from, whose other packages they use.
func TestTheCopiesAreFromTheVersionInGoMod(t *testing.T) {
	mod, err := os.ReadFile("../../../go.mod")
	if err != nil {
		t.Fatal(err)
	}
	for module, patches := range map[string]string{
		"gvisor.dev/gvisor":          "../PATCHES.md",
		"golang.zx2c4.com/wireguard": "../../wireguard-netstack/PATCHES.md",
	} {
		_, after, _ := strings.Cut(string(mod), "\t"+module+" ")
		version, _, _ := strings.Cut(after, "\n")
		text, err := os.ReadFile(patches)
		if err != nil {
			t.Fatal(err)
		}
		if version == "" || !strings.Contains(string(text), "`"+version+"`") {
			t.Errorf("%s is %q in go.mod, not in %s", module, version, patches)
		}
	}
}
