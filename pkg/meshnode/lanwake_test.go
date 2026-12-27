package meshnode

import (
	"bytes"
	"context"
	"net"
	"net/netip"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
)

var cardOfTheComputer = net.HardwareAddr{0x00, 0x11, 0x22, 0x33, 0x44, 0x55}

// asleep is a thing that answers from the packet that wakes it, until it is put to sleep again.
func asleep(t *testing.T, lan *lanShares) (awake *atomic.Bool, packets *atomic.Int64) {
	t.Helper()
	awake, packets = &atomic.Bool{}, &atomic.Int64{}
	dial := lan.dial
	lan.dial = func(ctx context.Context, network, address string) (net.Conn, error) {
		if !awake.Load() {
			return nil, syscall.EHOSTUNREACH
		}
		return dial(ctx, network, address)
	}
	lan.waker = newLANWaker(t.TempDir())
	lan.waker.card = func(netip.Addr) net.HardwareAddr { return cardOfTheComputer }
	lan.waker.send = func(card net.HardwareAddr, _ netip.Addr) error {
		if bytes.Equal(card, cardOfTheComputer) {
			packets.Add(1)
			awake.Store(true)
		}
		return nil
	}
	return awake, packets
}

func TestAComputerThatSleepsIsWokenByWhoOpensIt(t *testing.T) {
	lan, share, dial := lanHere(t, everybody)
	awake, packets := asleep(t, lan)
	share.Wake = true
	awake.Store(true)
	lan.add([]control.LANShare{share})
	if !heard(dial()) || packets.Load() != 0 {
		t.Fatal("a computer that is on is not reached, or was woken")
	}
	if got := lan.states(); len(got) != 1 || !got[0].Wakes {
		t.Fatalf("states %+v, want one that can be woken", got)
	}

	awake.Store(false)
	if !heard(dial()) || packets.Load() != 1 {
		t.Fatalf("the computer was not woken by the connection, %d packets", packets.Load())
	}

	// The look of the node itself wakes nothing.
	awake.Store(false)
	if _, err := lan.reach(t.Context(), share); err == nil || packets.Load() != 1 {
		t.Error("looking whether the computer answers woke it")
	}
}

func TestAComputerIsNotWokenUnlessSomebodyWantedIt(t *testing.T) {
	lan, share, dial := lanHere(t, everybody)
	awake, packets := asleep(t, lan)
	awake.Store(true)
	lan.add([]control.LANShare{share})
	if !heard(dial()) {
		t.Fatal("the computer is not reached")
	}
	awake.Store(false)
	if heard(dial()) || packets.Load() != 0 {
		t.Error("a computer was woken although nobody turned that on")
	}
	if lan.states()[0].Wakes {
		t.Error("reported as one that is woken")
	}
}

func TestNothingIsWokenForADeviceThatLostTheAccess(t *testing.T) {
	var in atomic.Bool
	in.Store(true)
	lan, share, dial := lanHere(t, func(netip.Addr, uint16) bool { return in.Load() })
	awake, _ := asleep(t, lan)
	var sent atomic.Int64
	lan.waker.send = func(net.HardwareAddr, netip.Addr) error { sent.Add(1); return nil } // it stays asleep
	share.Wake = true
	awake.Store(true)
	lan.add([]control.LANShare{share})
	if !heard(dial()) {
		t.Fatal("the computer is not reached")
	}
	awake.Store(false)
	c := dial()
	eventually(t, "the first packet", func() bool { return sent.Load() == 1 })
	in.Store(false)
	lan.add([]control.LANShare{share})
	if heard(c) {
		t.Error("the connection outlived the access")
	}
	lan.waker.mu.Lock()
	clear(lan.waker.sent)
	lan.waker.mu.Unlock()
	time.Sleep(2 * lanWakeLook)
	if sent.Load() != 1 {
		t.Error("the node goes on waking a computer for a device that may not use it")
	}
}

func TestTheCardIsKeptOnTheNodeWhileTheThingIsOpen(t *testing.T) {
	folder, host := t.TempDir(), netip.MustParseAddr("192.168.1.50")
	w := newLANWaker(folder)
	w.card = func(netip.Addr) net.HardwareAddr { return cardOfTheComputer }
	w.learn(host)
	if again := newLANWaker(folder); !again.knows(host) {
		t.Error("the card is forgotten after a restart")
	}
	w.forget(func(netip.Addr) bool { return false })
	if again := newLANWaker(folder); w.knows(host) || again.knows(host) {
		t.Error("the card of a thing that is not open any more is kept")
	}
}

func TestTheHelperSeesTheHomeForANodeInAContainer(t *testing.T) {
	socket, host := t.TempDir()+"/wake.sock", netip.MustParseAddr("192.168.1.50")
	woken := make(chan string, 4)
	ctx, stop := context.WithCancel(t.Context())
	ended := make(chan error, 1)
	go func() {
		ended <- serveWaking(ctx, socket, []netip.Prefix{netip.MustParsePrefix("192.168.1.0/24")},
			func(a netip.Addr) net.HardwareAddr {
				if a == host {
					return cardOfTheComputer
				}
				return nil
			},
			func(card net.HardwareAddr, a netip.Addr) error { woken <- card.String() + " " + a.String(); return nil })
	}()
	w := newLANWaker(t.TempDir())
	w.useHelper(socket)
	eventually(t, "the card from the helper", func() bool { w.learn(host); return w.knows(host) })
	w.wake(host)
	if got := <-woken; got != "00:11:22:33:44:55 192.168.1.50" {
		t.Errorf("woken: %q", got)
	}
	if err := w.send(cardOfTheComputer, netip.MustParseAddr("192.168.2.50")); err == nil || len(woken) != 0 {
		t.Error("the helper wakes something outside the home network")
	}
	w.learn(netip.MustParseAddr("192.168.1.51"))
	if w.knows(netip.MustParseAddr("192.168.1.51")) {
		t.Error("a computer without a card is known")
	}
	stop()
	if err := <-ended; err != nil {
		t.Error(err)
	}
}

func TestCardInReadsTheTableOfLinux(t *testing.T) {
	table := []byte(`IP address       HW type     Flags       HW address            Mask     Device
192.168.1.50     0x1         0x2         00:11:22:33:44:55     *        eth0
192.168.1.51     0x1         0x0         00:00:00:00:00:00     *        eth0
192.168.1.52     0x1         0x2         01:00:5e:00:00:01     *        eth0
`)
	for host, want := range map[string]string{
		"192.168.1.50": "00:11:22:33:44:55", "192.168.1.51": "", "192.168.1.52": "", "192.168.1.5": "",
	} {
		if got := cardIn(table, netip.MustParseAddr(host)).String(); got != want {
			t.Errorf("%s: %q, want %q", host, got, want)
		}
	}
}

func TestTheWakePacket(t *testing.T) {
	p := wakePacket(cardOfTheComputer)
	if len(p) != 102 || !bytes.Equal(p[:6], []byte{255, 255, 255, 255, 255, 255}) || !bytes.Equal(p[6:12], cardOfTheComputer) || !bytes.Equal(p[96:], cardOfTheComputer) {
		t.Errorf("% x is not the packet a card wakes up for", p)
	}
	for network, want := range map[string]string{"192.168.1.7/24": "192.168.1.255", "10.1.2.3/14": "10.3.255.255"} {
		if got := everybodyIn(netip.MustParsePrefix(network)).String(); got != want {
			t.Errorf("%s: %s, want %s", network, got, want)
		}
	}
}

func TestAComputerIsWokenWhenTheControlPlaneSaysSo(t *testing.T) {
	sleeping := func(wake bool) (*netmapHolder, *lanShares, control.LANShare, *atomic.Int64) {
		lan, share, dial := lanHere(t, everybody)
		awake, packets := asleep(t, lan)
		share.Wake = wake
		awake.Store(true)
		lan.add([]control.LANShare{share})
		if !heard(dial()) {
			t.Fatal("the computer is not reached")
		}
		awake.Store(false)
		holder := &netmapHolder{}
		holder.set(&netmapManager{lan: lan})
		return holder, lan, share, packets
	}

	// Nobody allowed it to be woken, or the port is none of this node's.
	holder, _, share, packets := sleeping(false)
	holder.wakePorts(t.Context(), []uint16{share.Port, share.Port + 1})
	time.Sleep(200 * time.Millisecond)
	if packets.Load() != 0 {
		t.Fatal("a computer was woken although nobody turned that on")
	}

	holder, lan, share, packets := sleeping(true)
	holder.wakePorts(t.Context(), []uint16{share.Port})
	eventually(t, "the packet", func() bool { return packets.Load() == 1 })

	// One that is on already needs nothing.
	lan.waker.mu.Lock()
	clear(lan.waker.sent)
	lan.waker.mu.Unlock()
	holder.wakePorts(t.Context(), []uint16{share.Port})
	time.Sleep(200 * time.Millisecond)
	if packets.Load() != 1 {
		t.Error("a computer that is on was woken")
	}
}
