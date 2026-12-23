package dataplane

import (
	"errors"
	"net"
	"os"
	"sync"
	"time"

	pqconn "github.com/tailscale/wireguard-go/conn"
	"github.com/tailscale/wireguard-go/device"
	pqtun "github.com/tailscale/wireguard-go/tun"
	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/tun"
)

// The mesh device runs on Tailscale's fork of wireguard-go (ADR 0050), because that fork has a
// hybrid X25519 + ML-KEM-768 handshake and upstream WireGuard has none. Only its device
// package is used: the interface, the sockets, the filter and the Mux stay on upstream's tun
// and conn packages. The fork hands packets over in one shared slab where upstream uses one
// buffer per packet, so the two types below translate between the two shapes. They copy
// packets and decide nothing.

// slabGap is the free space the engine asks for around each packet of a TUN batch; it writes
// the message header and the authentication tag there.
const slabGap = pqtun.ReadPacketSpacing

// engineReadOffset is the headroom given to upstream's tun.Device on a read, the same value
// upstream's own device uses (the size of a transport message header).
const engineReadOffset = device.MessageTransportHeaderSize

// upstreamBufferSize is the size of each buffer upstream's tun and conn packages read into. The
// engine's own MaxSegmentSize is smaller on Android, where a coalesced datagram would be cut.
const upstreamBufferSize = 65535

// batch holds what one upstream read returned until it has been handed to the engine. A read
// whose packets do not all fit in the engine's slab is handed over in more than one call.
type batch struct {
	bufs  [][]byte
	sizes []int
	n     int // packets in bufs
	next  int // first packet not handed over yet
	err   error
}

func (b *batch) init(count, size int) {
	b.bufs = make([][]byte, count)
	for i := range b.bufs {
		b.bufs[i] = make([]byte, size)
	}
	b.sizes = make([]int, count)
}

// engineTUN is the engine's view of an upstream tun.Device. Read is called by one goroutine.
type engineTUN struct {
	dev    tun.Device
	b      batch
	events chan pqtun.Event
	roomy  sync.Pool // *roomyBatch, for Write
}

func newEngineTUN(dev tun.Device) *engineTUN {
	t := &engineTUN{dev: dev, events: make(chan pqtun.Event, 4)}
	go func() {
		defer close(t.events)
		for e := range dev.Events() {
			var out pqtun.Event
			if e&tun.EventUp != 0 {
				out |= pqtun.EventUp
			}
			if e&tun.EventDown != 0 {
				out |= pqtun.EventDown
			}
			if e&tun.EventMTUUpdate != 0 {
				out |= pqtun.EventMTUUpdate
			}
			t.events <- out
		}
	}()
	return t
}

func (t *engineTUN) Read(slab []byte, packets []pqtun.ReadPacket) (int, error) {
	b := &t.b
	if b.bufs == nil {
		b.init(len(packets), engineReadOffset+upstreamBufferSize)
	}
	if b.next >= b.n && b.err == nil {
		b.next = 0
		b.n, b.err = t.dev.Read(b.bufs, b.sizes, engineReadOffset)
	}
	out, at := 0, slabGap
	for b.next < b.n && out < len(packets) {
		size := b.sizes[b.next]
		if at+size+slabGap > len(slab) {
			if out > 0 {
				return out, nil // the rest goes into the next slab
			}
			b.next++ // larger than any packet the engine can carry
			continue
		}
		if size > 0 {
			copy(slab[at:], b.bufs[b.next][engineReadOffset:engineReadOffset+size])
			packets[out] = pqtun.ReadPacket{Offset: at, Size: size}
			out++
			at += size + slabGap
		}
		b.next++
	}
	if b.next < b.n {
		return out, nil
	}
	err := b.err
	b.err = nil
	if errors.Is(err, tun.ErrTooManySegments) {
		// The engine treats its own value of this error as "carry on" and any other as fatal.
		err = pqtun.ErrTooManySegments
	}
	return out, err
}

// Write hands a batch to the interface. On Linux upstream joins consecutive segments of a TCP
// flow into one write, in place: it appends to the first packet's buffer, up to the buffer's
// capacity. The engine's packets lie close behind one another in one slab, so there is no room
// to join them and nothing may be written behind one. A batch that could be joined is
// therefore moved into buffers with room. It may be called from several goroutines.
func (t *engineTUN) Write(bufs [][]byte, offset int) (int, error) {
	if len(bufs) < 2 || t.dev.BatchSize() < 2 {
		return t.dev.Write(bufs, offset)
	}
	w, _ := t.roomy.Get().(*roomyBatch)
	if w == nil {
		w = &roomyBatch{}
	}
	for len(w.store) < len(bufs) {
		w.store = append(w.store, make([]byte, engineReadOffset+upstreamBufferSize))
	}
	w.bufs = w.bufs[:0]
	for i, b := range bufs {
		if len(b) > len(w.store[i]) {
			t.roomy.Put(w)
			return t.dev.Write(bufs, offset)
		}
		w.bufs = append(w.bufs, w.store[i][:copy(w.store[i], b)])
	}
	n, err := t.dev.Write(w.bufs, offset)
	t.roomy.Put(w)
	return n, err
}

// roomyBatch is a set of buffers with the capacity upstream needs to join segments.
type roomyBatch struct {
	store [][]byte
	bufs  [][]byte
}

func (t *engineTUN) File() *os.File             { return t.dev.File() }
func (t *engineTUN) MTU() (int, error)          { return t.dev.MTU() }
func (t *engineTUN) Name() (string, error)      { return t.dev.Name() }
func (t *engineTUN) Events() <-chan pqtun.Event { return t.events }
func (t *engineTUN) BatchSize() int             { return t.dev.BatchSize() }
func (t *engineTUN) Close() error               { return t.dev.Close() }

// engineBind is the engine's view of an upstream conn.Bind.
type engineBind struct {
	bind conn.Bind
	runs sync.Pool // *sendRun
}

// sendRun is the packets of one Send, moved into memory of their own.
type sendRun struct {
	store []byte
	bufs  [][]byte
}

func newEngineBind(bind conn.Bind) *engineBind {
	return &engineBind{bind: bind, runs: sync.Pool{New: func() any { return new(sendRun) }}}
}

func (e *engineBind) Open(port uint16) ([]pqconn.ReceiveFunc, uint16, error) {
	fns, actual, err := e.bind.Open(port)
	if err != nil {
		return nil, 0, err
	}
	out := make([]pqconn.ReceiveFunc, len(fns))
	for i, fn := range fns {
		out[i] = engineReceive(fn, e.bind.BatchSize())
	}
	return out, actual, nil
}

// receiveErrorPause paces a receive function that keeps failing. The engine retries a failed
// read at once and for ever, where upstream's device waited between tries.
const receiveErrorPause = time.Second / 3

// engineReceive adapts one upstream receive function. The engine calls each from one goroutine.
func engineReceive(fn conn.ReceiveFunc, count int) pqconn.ReceiveFunc {
	var b batch
	eps := make([]conn.Endpoint, count)
	return func(slab []byte, packets []pqconn.ReceivedPacket) (int, error) {
		if b.bufs == nil {
			b.init(count, upstreamBufferSize)
		}
		if b.next >= b.n {
			n, err := fn(b.bufs, b.sizes, eps)
			if err != nil {
				b.n, b.next = 0, 0
				if !errors.Is(err, net.ErrClosed) {
					time.Sleep(receiveErrorPause)
				}
				return 0, err
			}
			b.n, b.next = n, 0
		}
		out, at := 0, 0
		for b.next < b.n && out < len(packets) {
			size := b.sizes[b.next]
			if at+size > len(slab) {
				if out > 0 {
					break
				}
				b.next++
				continue
			}
			if size > 0 {
				copy(slab[at:], b.bufs[b.next][:size])
				packets[out] = pqconn.ReceivedPacket{Offset: at, Size: size, Endpoint: eps[b.next]}
				out++
				at += size
			}
			b.next++
		}
		return out, nil
	}
}

// Send hands the packets of one peer to upstream's socket, without the reserved bytes in front.
//
// On Linux upstream joins packets of a batch into one datagram for the kernel to split, in place:
// it appends each to the one before, up to that one's capacity. In the engine's slab the bytes
// behind a packet belong to the next one, which may be another peer's, so a batch is moved into
// memory of its own. There the packets lie end to end, each with capacity to the end of the
// run: appending a packet to the one before writes the bytes that are already there. That
// needs no room per packet, and a second try with the same buffers, which upstream makes when
// the interface refuses joined packets, finds them unchanged. A lone packet is sent from where it
// is, with its capacity cut off.
func (e *engineBind) Send(bufs [][]byte, ep pqconn.Endpoint, offset int) error {
	run := e.runs.Get().(*sendRun)
	run.bufs = run.bufs[:0]
	if len(bufs) == 1 {
		b := bufs[0]
		run.bufs = append(run.bufs, b[offset:len(b):len(b)])
	} else {
		total := 0
		for _, b := range bufs {
			total += len(b) - offset
		}
		if cap(run.store) < total {
			run.store = make([]byte, total)
		}
		store, at := run.store[:total], 0
		for _, b := range bufs {
			end := at + copy(store[at:], b[offset:])
			run.bufs = append(run.bufs, store[at:end])
			at = end
		}
	}
	err := e.bind.Send(run.bufs, ep)
	clear(run.bufs)
	e.runs.Put(run)
	var off conn.ErrUDPGSODisabled
	if errors.As(err, &off) {
		// Upstream says that it stopped joining and sent the packets again. The engine knows only
		// its own type of this error; what matters to it is how the second try went.
		return off.RetryErr
	}
	return err
}

func (e *engineBind) ParseEndpoint(s string) (pqconn.Endpoint, error) { return e.bind.ParseEndpoint(s) }
func (e *engineBind) SetMark(mark uint32) error                       { return e.bind.SetMark(mark) }
func (e *engineBind) BatchSize() int                                  { return e.bind.BatchSize() }
func (e *engineBind) Close() error                                    { return e.bind.Close() }
