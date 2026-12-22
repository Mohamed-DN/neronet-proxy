package dataplane

import (
	"bytes"
	"errors"
	"io"
	"net"
	"testing"
	"time"

	pqconn "github.com/tailscale/wireguard-go/conn"
	pqtun "github.com/tailscale/wireguard-go/tun"
	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/tun"
)

// The translation between upstream's buffers and the engine's slab must neither lose, reorder nor
// overlap packets: what it damaged would look like loss inside the tunnel.

type scriptedTUN struct {
	tun.Device
	reads []scriptedRead
}

type scriptedRead struct {
	packets [][]byte
	err     error
}

func (s *scriptedTUN) Read(bufs [][]byte, sizes []int, offset int) (int, error) {
	if len(s.reads) == 0 {
		return 0, io.EOF
	}
	r := s.reads[0]
	s.reads = s.reads[1:]
	for i, p := range r.packets {
		sizes[i] = copy(bufs[i][offset:], p)
	}
	return len(r.packets), r.err
}

func sized(sizes ...int) [][]byte {
	out := make([][]byte, len(sizes))
	for i, n := range sizes {
		out[i] = bytes.Repeat([]byte{byte(i + 1)}, n)
	}
	return out
}

func TestEngineReadsEveryPacketOnceWithRoomAroundIt(t *testing.T) {
	want := sized(1280, 1, 1280, 700, 1280, 1280, 40)
	e := &engineTUN{dev: &scriptedTUN{reads: []scriptedRead{{packets: want}, {packets: nil}, {packets: want[:1]}}}}
	slab := make([]byte, 3*1280+4*slabGap) // the batch does not fit in one
	packets := make([]pqtun.ReadPacket, 8)
	var got [][]byte
	for {
		n, err := e.Read(slab, packets)
		end := 0
		for _, p := range packets[:n] {
			if p.Offset-end < slabGap {
				t.Fatalf("packet at %d starts %d bytes after the last one, the engine needs %d", p.Offset, p.Offset-end, slabGap)
			}
			end = p.Offset + p.Size
			got = append(got, bytes.Clone(slab[p.Offset:end]))
		}
		if len(slab)-end < slabGap && n > 0 {
			t.Fatalf("only %d bytes left behind the last packet", len(slab)-end)
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	want = append(want, want[0])
	if len(got) != len(want) {
		t.Fatalf("%d packets came out of %d", len(got), len(want))
	}
	for i := range want {
		if !bytes.Equal(got[i], want[i]) {
			t.Fatalf("packet %d was changed", i)
		}
	}
}

func TestEngineReadHandsOverPacketsBeforeTheirError(t *testing.T) {
	e := &engineTUN{dev: &scriptedTUN{reads: []scriptedRead{
		{packets: sized(900, 900), err: tun.ErrTooManySegments},
		{packets: sized(5000, 100)}, // the first is larger than the slab
	}}}
	slab, packets := make([]byte, 900+2*slabGap), make([]pqtun.ReadPacket, 8)
	if n, err := e.Read(slab, packets); n != 1 || err != nil {
		t.Fatalf("first part: %d, %v; the error belongs to the end of the batch", n, err)
	}
	if n, err := e.Read(slab, packets); n != 1 || !errors.Is(err, pqtun.ErrTooManySegments) {
		t.Fatalf("second part: %d, %v; any other error stops the engine", n, err)
	}
	if n, err := e.Read(slab, packets); n != 1 || err != nil || packets[0].Size != 100 {
		t.Fatalf("after a packet that cannot fit: %d, %v, %+v", n, err, packets[0])
	}
}

func TestEngineReceivesABatchInParts(t *testing.T) {
	want := sized(1348, 0, 60, 1200, 1200)
	calls := 0
	recv := engineReceive(func(bufs [][]byte, sizes []int, eps []conn.Endpoint) (int, error) {
		calls++
		if calls > 1 {
			return 0, net.ErrClosed
		}
		for i, p := range want {
			sizes[i] = copy(bufs[i], p)
			eps[i] = &conn.StdNetEndpoint{}
		}
		return len(want), nil
	}, 8)
	slab, packets := make([]byte, 1500), make([]pqconn.ReceivedPacket, 8)
	var got [][]byte
	for {
		n, err := recv(slab, packets)
		if errors.Is(err, net.ErrClosed) {
			break
		}
		for _, p := range packets[:n] {
			if p.Endpoint == nil {
				t.Fatal("a packet lost its source")
			}
			got = append(got, bytes.Clone(slab[p.Offset:p.Offset+p.Size]))
		}
	}
	// The empty one is a packet the Mux refused.
	if !bytes.Equal(bytes.Join(got, nil), bytes.Join(want, nil)) || len(got) != 4 {
		t.Fatalf("%d packets came out, or were changed", len(got))
	}
}

func TestAFailingSocketDoesNotSpinTheEngine(t *testing.T) {
	recv := engineReceive(func([][]byte, []int, []conn.Endpoint) (int, error) { return 0, errors.New("socket trouble") }, 1)
	start := time.Now()
	if _, err := recv(make([]byte, 100), make([]pqconn.ReceivedPacket, 1)); err == nil || time.Since(start) < receiveErrorPause/2 {
		t.Fatalf("err = %v after %v; the engine tries again at once", err, time.Since(start))
	}
}

type sentBind struct {
	conn.Bind
	got [][]byte
}

func (s *sentBind) Send(bufs [][]byte, _ conn.Endpoint) error {
	for _, b := range bufs {
		s.got = append(s.got, bytes.Clone(b))
	}
	return nil
}

func TestEngineSendsWithoutTheReservedBytes(t *testing.T) {
	s := &sentBind{}
	if err := newEngineBind(s).Send([][]byte{[]byte("--------one"), []byte("--------two")}, nil, 8); err != nil {
		t.Fatal(err)
	}
	if len(s.got) != 2 || string(s.got[0]) != "one" || string(s.got[1]) != "two" {
		t.Fatalf("sent %q", s.got)
	}
}

type capturedTUN struct {
	tun.Device
	batch, room int
	got         [][]byte
}

func (c *capturedTUN) BatchSize() int { return c.batch }
func (c *capturedTUN) Write(bufs [][]byte, offset int) (int, error) {
	c.room, c.got = 1<<20, nil
	for _, b := range bufs {
		c.room = min(c.room, cap(b))
		c.got = append(c.got, bytes.Clone(b[offset:]))
	}
	return len(bufs), nil
}

// Upstream joins TCP segments inside the first one's buffer. Given buffers with no spare capacity it
// silently stops joining: the tunnel worked and a third of its throughput was gone (measured
// between two nodes with kernel interfaces, 1.8 Gbit/s instead of 2.4).
func TestEngineWritesABatchWithRoomToJoinSegments(t *testing.T) {
	const offset = 16
	slab := make([]byte, 8192)
	var bufs [][]byte
	for i, p := range sized(1300, 1300, 700) {
		at := i * 2000
		copy(slab[at+offset:], p)
		bufs = append(bufs, slab[at:at+offset+len(p):at+offset+len(p)])
	}
	c := &capturedTUN{batch: 128}
	e := &engineTUN{dev: c}
	for range 2 { // the second time with used buffers
		if n, err := e.Write(bufs, offset); n != 3 || err != nil {
			t.Fatalf("wrote %d, %v", n, err)
		}
		if c.room < 65535 {
			t.Fatalf("a buffer has room for %d bytes: no segment can be joined", c.room)
		}
		if !bytes.Equal(bytes.Join(c.got, nil), bytes.Join(sized(1300, 1300, 700), nil)) {
			t.Fatal("the batch was changed")
		}
	}
}
