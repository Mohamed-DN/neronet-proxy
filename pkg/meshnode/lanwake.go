package meshnode

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"log"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/sovereign/proxy/v4/internal/durable"
)

// Waking a computer of the home network (ADR 0073). It sleeps, somebody who may use it opens it, and the node beside it
// sends the packet that its network card wakes up for (Wake-on-LAN). Whoever may open the thing is who may wake it, and
// nobody has to press anything first.
//
// The packet needs the hardware address of the card. The node notes it whenever the thing answers, and it never leaves the
// node: the control plane hears only whether it is known.

// LANWakeCapability tells the control plane that this node can wake a thing of its network.
const LANWakeCapability = "lan-wake-v1"

// LANWakeNowCapability tells the control plane that this node also wakes one when it is told to, with no visitor there.
const LANWakeNowCapability = "lan-wake-now-v1"

const (
	// maxWakePorts bounds what one answer of the control plane can have this node wake.
	maxWakePorts = 8

	// lanWakeTime is how long a visitor waits for a computer to start. Starting from nothing takes about a minute.
	lanWakeTime = 90 * time.Second
	// lanWakeEvery is the time between two packets to one thing, lanWakeLook between two looks whether it is up.
	lanWakeEvery = 5 * time.Second
	lanWakeLook  = time.Second
	lanWakePort  = 9

	lanWakeFile = "lan-wake.json"
)

// canWakeLAN says whether this system tells which card has an address.
func canWakeLAN() bool { return runtime.GOOS == "linux" }

type lanWaker struct {
	path string
	card func(host netip.Addr) net.HardwareAddr // of a thing that has just answered
	send func(card net.HardwareAddr, host netip.Addr) error

	mu    sync.Mutex
	cards map[netip.Addr]string
	sent  map[netip.Addr]time.Time
	// looked is when the card of a thing was last looked for: once in a while is enough for one that is known.
	looked map[netip.Addr]time.Time
}

func newLANWaker(folder string) *lanWaker {
	w := &lanWaker{path: filepath.Join(folder, lanWakeFile), card: neighbour, send: sendWake,
		cards: map[netip.Addr]string{}, sent: map[netip.Addr]time.Time{}, looked: map[netip.Addr]time.Time{}}
	if raw, err := os.ReadFile(w.path); err == nil {
		if err := json.Unmarshal(raw, &w.cards); err != nil {
			log.Printf("[SOVEREIGN-NODE] Home network: %s cannot be read, the computers are learnt again: %v", w.path, err)
			w.cards = map[netip.Addr]string{}
		}
	}
	return w
}

// knows says whether the thing at an address can be woken.
func (w *lanWaker) knows(host netip.Addr) bool {
	if w == nil {
		return false
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.cards[host] != ""
}

// learn notes the card of a thing that has just answered.
func (w *lanWaker) learn(host netip.Addr) {
	if w == nil {
		return
	}
	w.mu.Lock()
	fresh := w.cards[host] != "" && time.Since(w.looked[host]) < lanCheckEvery/2
	w.mu.Unlock()
	if fresh {
		return
	}
	card := w.card(host)
	if card == nil {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	w.looked[host] = time.Now()
	if w.cards[host] == card.String() {
		return
	}
	w.cards[host] = card.String()
	w.keepLocked()
}

// forget drops the cards of things that this node opens no more.
func (w *lanWaker) forget(still func(netip.Addr) bool) {
	if w == nil {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	changed := false
	for host := range w.cards {
		if !still(host) {
			delete(w.cards, host)
			delete(w.sent, host)
			delete(w.looked, host)
			changed = true
		}
	}
	if changed {
		w.keepLocked()
	}
}

func (w *lanWaker) keepLocked() {
	raw, err := json.Marshal(w.cards)
	if err == nil {
		err = durable.Write(w.path, raw, 0o600) // whole after a power cut too: a computer that sleeps cannot be learnt again
	}
	if err != nil {
		log.Printf("[SOVEREIGN-NODE] Home network: which computers can be woken is forgotten after a restart: %v", err)
	}
}

// wake sends the packet, unless one has just gone.
func (w *lanWaker) wake(host netip.Addr) {
	w.mu.Lock()
	card, err := net.ParseMAC(w.cards[host])
	if err != nil || time.Since(w.sent[host]) < lanWakeEvery {
		w.mu.Unlock()
		return
	}
	w.sent[host] = time.Now()
	w.mu.Unlock()
	if err := w.send(card, host); err != nil {
		log.Printf("[SOVEREIGN-NODE] Home network: %s cannot be woken: %v", host, err)
	}
}

// up wakes a thing and dials it until it answers or ctx ends.
func (w *lanWaker) up(ctx context.Context, host netip.Addr, dial func(context.Context) (net.Conn, error)) (net.Conn, error) {
	log.Printf("[SOVEREIGN-NODE] Home network: %s does not answer, waking it", host)
	for {
		w.wake(host)
		one, cancel := context.WithTimeout(ctx, lanDialTime)
		c, err := dial(one)
		cancel()
		if err == nil || !sleepCtx(ctx, lanWakeLook) {
			return c, err
		}
	}
}

// wakePorts wakes the things that these ports of the node lead to, when somebody told the control plane to. It wakes what a
// visitor would, and does not hold up the heartbeat it came with.
func (h *netmapHolder) wakePorts(ctx context.Context, ports []uint16) {
	m := h.get()
	if m == nil {
		return
	}
	for _, port := range ports[:min(len(ports), maxWakePorts)] {
		share, open, ok := m.lan.on(port)
		if !ok || !open || !share.Wake {
			continue
		}
		go func() {
			if c, err := m.lan.visit(ctx, share); err == nil {
				_ = c.Close()
			}
		}()
	}
}

// neighbour asks the system for the card that has an address in one of its own networks. Nil for one behind a router: the
// packet would not get there.
func neighbour(host netip.Addr) net.HardwareAddr {
	raw, err := os.ReadFile("/proc/net/arp")
	if err != nil {
		return nil
	}
	return cardIn(raw, host)
}

// cardIn reads the table of Linux: address, type, flags, card, mask, device. An entry without bit 2 is not complete.
func cardIn(table []byte, host netip.Addr) net.HardwareAddr {
	for lines := bufio.NewScanner(bytes.NewReader(table)); lines.Scan(); {
		f := strings.Fields(lines.Text())
		if len(f) != 6 || f[0] != host.String() || f[2] != "0x2" && f[2] != "0x6" {
			continue
		}
		card, err := net.ParseMAC(f[3])
		if err != nil || len(card) != 6 || bytes.Equal(card, make([]byte, 6)) || card[0]&1 != 0 {
			return nil
		}
		return card
	}
	return nil
}

// wakePacket is six bytes of ones and sixteen times the address of the card.
func wakePacket(card net.HardwareAddr) []byte {
	return append(bytes.Repeat([]byte{0xff}, 6), bytes.Repeat(card, 16)...)
}

// sendWake sends the packet to everybody in the network of the thing, because a computer that is off has no address.
func sendWake(card net.HardwareAddr, host netip.Addr) error {
	to := netip.AddrFrom4([4]byte{255, 255, 255, 255})
	addrs, _ := net.InterfaceAddrs()
	for _, a := range addrs {
		if p, err := netip.ParsePrefix(a.String()); err == nil && p.Addr().Is4() && p.Contains(host) {
			to = everybodyIn(p)
			break
		}
	}
	c, err := net.DialUDP("udp4", nil, net.UDPAddrFromAddrPort(netip.AddrPortFrom(to, lanWakePort)))
	if err != nil {
		return err
	}
	_, err = c.Write(wakePacket(card))
	_ = c.Close()
	return err
}

// everybodyIn is the last address of a network.
func everybodyIn(p netip.Prefix) netip.Addr {
	a := p.Addr().As4()
	for bit := p.Bits(); bit < 32; bit++ {
		a[bit/8] |= 0x80 >> (bit % 8)
	}
	return netip.AddrFrom4(a)
}
