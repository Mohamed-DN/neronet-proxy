package dataplane

import (
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/tailscale/wireguard-go/device"
	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/tun"

	"github.com/sovereign/proxy/v4/pkg/crypto"
)

// batchTUN is an interface that hands over whole batches, as a kernel interface with segmentation
// offload does. The userspace stack used elsewhere in these tests hands over one packet at a time,
// so nothing there exercises a batch.
type batchTUN struct {
	in     chan [][]byte
	events chan tun.Event
	once   sync.Once
	closed chan struct{}

	mu  sync.Mutex
	got map[uint32]int // sequence number -> times delivered intact
	bad int
}

func newBatchTUN() *batchTUN {
	b := &batchTUN{in: make(chan [][]byte), events: make(chan tun.Event, 1), closed: make(chan struct{}), got: map[uint32]int{}}
	b.events <- tun.EventUp
	return b
}

func (b *batchTUN) Read(bufs [][]byte, sizes []int, offset int) (int, error) {
	select {
	case packets := <-b.in:
		for i, p := range packets {
			sizes[i] = copy(bufs[i][offset:], p)
		}
		return len(packets), nil
	case <-b.closed:
		return 0, os.ErrClosed
	}
}

func (b *batchTUN) Write(bufs [][]byte, offset int) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, p := range bufs {
		if seq, ok := checkNumbered(p[offset:]); ok {
			b.got[seq]++
		} else {
			b.bad++
		}
	}
	return len(bufs), nil
}

func (b *batchTUN) delivered() (intact, bad int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.got), b.bad
}

func (b *batchTUN) File() *os.File           { return nil }
func (b *batchTUN) MTU() (int, error)        { return DefaultMTU, nil }
func (b *batchTUN) Name() (string, error)    { return "batch", nil }
func (b *batchTUN) Events() <-chan tun.Event { return b.events }
func (b *batchTUN) BatchSize() int           { return conn.IdealBatchSize }
func (b *batchTUN) Close() error {
	b.once.Do(func() { close(b.closed); close(b.events) })
	return nil
}

// numbered is an IPv4 packet that carries its number and bytes derived from it.
func numbered(dst netip.Addr, seq uint32, size int) []byte {
	p := make([]byte, size)
	p[0] = 0x45
	binary.BigEndian.PutUint16(p[2:], uint16(size))
	copy(p[12:], []byte{100, 64, 0, 1})
	copy(p[16:], dst.AsSlice())
	binary.BigEndian.PutUint32(p[20:], seq)
	for i := 24; i < size; i++ {
		p[i] = byte(seq) + byte(i)
	}
	return p
}

func checkNumbered(p []byte) (uint32, bool) {
	if len(p) < 24 {
		return 0, false
	}
	seq := binary.BigEndian.Uint32(p[20:])
	for i := 24; i < len(p); i++ {
		if p[i] != byte(seq)+byte(i) {
			return 0, false
		}
	}
	return seq, true
}

// Packets for several peers lie next to each other in the engine's memory. Upstream joins the
// packets of one peer by writing behind the first of them, so what it is given must not share
// memory with another peer's. A tunnel to one peer never shows this.
func TestPacketsForTwoPeersInOneBatchBothArrive(t *testing.T) {
	type end struct {
		keys *crypto.Keypair
		tun  *batchTUN
		wg   *device.Device
		port uint16
	}
	start := func() end {
		keys, err := crypto.GenerateKeypair()
		if err != nil {
			t.Fatal(err)
		}
		pc, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
		if err != nil {
			t.Fatal(err)
		}
		port := uint16(pc.LocalAddr().(*net.UDPAddr).Port)
		_ = pc.Close()
		e := end{keys: keys, tun: newBatchTUN(), port: port}
		e.wg = device.NewDevice(newEngineTUN(e.tun), newEngineBind(conn.NewStdNetBind()), device.NewLogger(device.LogLevelSilent, ""))
		t.Cleanup(e.wg.Close)
		if err := e.wg.IpcSet(fmt.Sprintf("private_key=%x\nlisten_port=%d\n", keys.PrivateKey[:], port)); err != nil {
			t.Fatal(err)
		}
		if err := e.wg.Up(); err != nil {
			t.Fatal(err)
		}
		return e
	}
	peer := func(of end, to end, addr string) {
		if err := of.wg.IpcSet(fmt.Sprintf("public_key=%x\nhybrid=true\nendpoint=127.0.0.1:%d\nallowed_ip=%s/32\n", to.keys.PublicKey[:], to.port, addr)); err != nil {
			t.Fatal(err)
		}
	}
	sender := start()
	addrs := []netip.Addr{netip.MustParseAddr("100.64.0.2"), netip.MustParseAddr("100.64.0.3")}
	ends := []end{start(), start()}
	for i, e := range ends {
		peer(sender, e, addrs[i].String())
		peer(e, sender, "100.64.0.1")
	}
	seq := uint32(0)
	send := func(count, size int) {
		var packets [][]byte
		for i := range count {
			packets = append(packets, numbered(addrs[i%2], seq, size))
			seq++
		}
		sender.tun.in <- packets
	}
	arrived := func() int {
		n := 0
		for i, e := range ends {
			intact, bad := e.tun.delivered()
			if bad != 0 {
				t.Fatalf("peer %d was given %d damaged packet(s)", i, bad)
			}
			n += intact
		}
		return n
	}
	wait := func(want int, limit time.Duration) int {
		deadline := time.Now().Add(limit)
		for arrived() < want && time.Now().Before(deadline) {
			time.Sleep(2 * time.Millisecond)
		}
		return arrived()
	}
	send(2, 60) // brings both sessions up
	if n := wait(2, 10*time.Second); n != 2 {
		t.Fatalf("%d of 2 sessions came up", n)
	}
	// One batch at a time, each awaited: nothing here can be lost to a full socket buffer.
	for _, size := range []int{40, 100, 576, 1300} {
		for range 25 {
			send(32, size)
			if n := wait(int(seq), 2*time.Second); n != int(seq) {
				t.Fatalf("%d-byte packets: %d of %d arrived", size, n, seq)
			}
		}
	}
}

// lateBind behaves like upstream's socket: it joins packets in place, and here it learns afterwards that
// the interface cannot send joined packets, so it sends the same buffers again one by one.
type lateBind struct {
	conn.Bind
	joined, single []byte
}

func (l *lateBind) Send(bufs [][]byte, _ conn.Endpoint) error {
	first := bufs[0]
	for _, b := range bufs[1:] {
		if cap(first)-len(first) >= len(b) {
			first = append(first, b...)
		}
	}
	l.joined = append([]byte(nil), first...)
	for _, b := range bufs {
		l.single = append(l.single, b...)
	}
	return conn.ErrUDPGSODisabled{RetryErr: errors.New("the second try's own result")}
}

func TestASecondTryAfterJoiningSendsTheSamePackets(t *testing.T) {
	bufs := [][]byte{[]byte("--------first."), []byte("--------second"), []byte("--------third.")}
	l := &lateBind{}
	err := newEngineBind(l).Send(bufs, nil, 8)
	if want := "first.secondthird."; string(l.joined) != want || string(l.single) != want {
		t.Fatalf("joined %q, then one by one %q; want %q", l.joined, l.single, want)
	}
	// The engine knows only its own type of this error and would report a failure.
	if err == nil || err.Error() != "the second try's own result" {
		t.Fatalf("err = %v, want the result of the second try", err)
	}
}

func TestALonePacketCannotBeWrittenBehind(t *testing.T) {
	slab := []byte("--------onetwo")
	s := &capBind{}
	if err := newEngineBind(s).Send([][]byte{slab[:11]}, nil, 8); err != nil {
		t.Fatal(err)
	}
	if s.spare != 0 {
		t.Fatalf("the socket may write %d bytes behind the packet", s.spare)
	}
}

type capBind struct {
	conn.Bind
	spare int
}

func (c *capBind) Send(bufs [][]byte, _ conn.Endpoint) error {
	c.spare = cap(bufs[0]) - len(bufs[0])
	return nil
}
