package main

import (
	"bufio"
	"container/heap"
	"encoding/binary"
	"encoding/json"
	"flag"
	"fmt"
	"math/rand/v2"
	"os"
	"sync"
	"time"

	"golang.zx2c4.com/wireguard/tun"
)

// link is the access line of one site. A packet crosses the sender's line and then the receiver's.
type link struct {
	DelayMs   float64 `json:"delay_ms"`   // one way
	Loss      float64 `json:"loss"`       // 0..1, each way
	RateMbit  float64 `json:"rate_mbit"`  // each way, 0 is no limit
	QueueMs   float64 `json:"queue_ms"`   // how much the line may buffer before it drops, 0 is 50
	MTU       int     `json:"mtu"`        // 0 is no limit
	SilentMTU bool    `json:"silent_mtu"` // drop what is too big without the ICMP message
	NoPieces  bool    `json:"no_pieces"`  // drop IP fragments, as some mobile and corporate networks do
	BlockUDP  bool    `json:"block_udp"`
	Down      bool    `json:"down"`
}

type direction struct {
	busyUntil time.Time
}

type flowKey struct {
	Src, Dst byte
	Proto    byte
}

type counter struct {
	Packets, Bytes, Dropped, TooBig uint64
}

const headroom = 16 // the TUN device needs room before the packet for its offload header

type queued struct {
	at  time.Time
	seq uint64
	buf *[]byte
	n   int
}

type schedule []queued

func (s schedule) Len() int { return len(s) }
func (s schedule) Less(i, j int) bool {
	if s[i].at.Equal(s[j].at) {
		return s[i].seq < s[j].seq
	}
	return s[i].at.Before(s[j].at)
}
func (s schedule) Swap(i, j int) { s[i], s[j] = s[j], s[i] }
func (s *schedule) Push(x any)   { *s = append(*s, x.(queued)) }
func (s *schedule) Pop() any {
	old := *s
	last := old[len(old)-1]
	*s = old[:len(old)-1]
	return last
}

type wan struct {
	mu       sync.Mutex
	links    map[byte]link
	up, down map[byte]*direction
	stats    map[flowKey]*counter
	pending  schedule
	seq      uint64
	random   *rand.Rand
	wake     chan struct{}
	pool     sync.Pool
}

// impair forwards every packet routed into its TUN device back out of it, after the delay, rate, loss and
// size limit of the two sites it runs between. A site is the third byte of an address in 198.18.0.0/16.
//
// It is driven by JSON lines on standard input: {"links": {"1": {...}}} replaces the settings of the sites
// named, {"stats": true} prints the traffic counted since the last such request.
func impair(args []string) error {
	fs := flag.NewFlagSet("impair", flag.ExitOnError)
	name := fs.String("dev", "wan0", "TUN device to create")
	seed := fs.Uint64("seed", 1, "seed of the packet losses")
	_ = fs.Parse(args)

	dev, err := tun.CreateTUN(*name, 65000)
	if err != nil {
		return err
	}
	defer dev.Close()

	w := &wan{
		links: map[byte]link{}, up: map[byte]*direction{}, down: map[byte]*direction{},
		stats: map[flowKey]*counter{}, random: rand.New(rand.NewPCG(*seed, *seed)), wake: make(chan struct{}, 1),
	}
	w.pool.New = func() any { b := make([]byte, headroom+65535); return &b }
	failed := make(chan error, 2)
	go func() { failed <- w.read(dev) }()
	go func() { failed <- w.write(dev) }()
	go func() {
		for range dev.Events() {
		}
	}()
	fmt.Println(`{"ready":true}`)

	go func() {
		in := bufio.NewScanner(os.Stdin)
		for in.Scan() {
			var command struct {
				Links map[string]link `json:"links"`
				Stats bool            `json:"stats"`
			}
			if err := json.Unmarshal(in.Bytes(), &command); err != nil {
				failed <- err
				return
			}
			w.mu.Lock()
			for site, l := range command.Links {
				var id byte
				if _, err := fmt.Sscan(site, &id); err != nil {
					w.mu.Unlock()
					failed <- fmt.Errorf("site %q: %w", site, err)
					return
				}
				w.links[id] = l
			}
			answer := map[string]counter{}
			if command.Stats {
				for k, c := range w.stats {
					answer[fmt.Sprintf("%d>%d/%d", k.Src, k.Dst, k.Proto)] = *c
				}
				clear(w.stats)
			}
			w.mu.Unlock()
			line, _ := json.Marshal(answer)
			fmt.Println(string(line))
		}
		failed <- in.Err()
	}()
	return <-failed
}

func (w *wan) read(dev tun.Device) error {
	batch := dev.BatchSize()
	owners := make([]*[]byte, batch)
	bufs := make([][]byte, batch)
	sizes := make([]int, batch)
	for i := range bufs {
		owners[i] = w.pool.Get().(*[]byte)
		bufs[i] = *owners[i]
	}
	for {
		n, err := dev.Read(bufs, sizes, headroom)
		if err != nil {
			return fmt.Errorf("reading: %w", err)
		}
		now := time.Now()
		w.mu.Lock()
		for i := range n {
			packet := bufs[i][headroom : headroom+sizes[i]]
			at, tooBig, ok := w.admit(packet, now)
			if tooBig > 0 && packet[6]&0x40 == 0 {
				for _, piece := range fragments(packet, tooBig) {
					if at, _, ok := w.admit(piece, now); ok {
						b := w.pool.Get().(*[]byte)
						w.enqueue(at, b, copy((*b)[headroom:], piece))
					}
				}
			} else if tooBig > 0 && !w.silent(packet) {
				if reply := fragmentationNeeded(bufs[i][headroom:headroom+sizes[i]], tooBig); reply != nil {
					b := w.pool.Get().(*[]byte)
					w.enqueue(now, b, copy((*b)[headroom:], reply))
				}
			}
			if ok {
				w.enqueue(at, owners[i], sizes[i])
				owners[i] = w.pool.Get().(*[]byte)
				bufs[i] = *owners[i]
			}
		}
		w.mu.Unlock()
		select {
		case w.wake <- struct{}{}:
		default:
		}
	}
}

func (w *wan) enqueue(at time.Time, buf *[]byte, n int) {
	w.seq++
	heap.Push(&w.pending, queued{at, w.seq, buf, n})
}

// silent reports whether a packet that is too big disappears without word.
func (w *wan) silent(p []byte) bool { return w.links[p[14]].SilentMTU || w.links[p[18]].SilentMTU }

// fragments cuts a packet as a router does when the sender allows it.
func fragments(p []byte, mtu int) [][]byte {
	header, body := p[:20], p[20:]
	size := (mtu - len(header)) &^ 7
	flags := binary.BigEndian.Uint16(p[6:])
	var out [][]byte
	for at := 0; at < len(body); at += size {
		end := min(at+size, len(body))
		piece := append(append(make([]byte, 0, len(header)+end-at), header...), body[at:end]...)
		binary.BigEndian.PutUint16(piece[2:], uint16(len(piece)))
		more := flags & 0x2000
		if end < len(body) {
			more = 0x2000
		}
		binary.BigEndian.PutUint16(piece[6:], more|(flags&0x1fff+uint16(at/8)))
		piece[10], piece[11] = 0, 0
		binary.BigEndian.PutUint16(piece[10:], checksum(piece[:20]))
		out = append(out, piece)
	}
	return out
}

// admit decides whether a packet survives and when it arrives. tooBig is the size limit it broke.
func (w *wan) admit(p []byte, now time.Time) (at time.Time, tooBig int, ok bool) {
	if len(p) < 20 || p[0]>>4 != 4 || p[12] != 198 || p[16] != 198 {
		return now, 0, false
	}
	key := flowKey{p[14], p[18], p[9]}
	c := w.stats[key]
	if c == nil {
		c = &counter{}
		w.stats[key] = c
	}
	from, to := w.links[key.Src], w.links[key.Dst]
	if from.Down || to.Down || (key.Proto == 17 && (from.BlockUDP || to.BlockUDP)) {
		c.Dropped++
		return now, 0, false
	}
	for _, l := range []link{from, to} {
		if l.MTU > 0 && len(p) > l.MTU {
			c.TooBig++
			return now, l.MTU, false
		}
		if l.NoPieces && binary.BigEndian.Uint16(p[6:])&0x3fff != 0 {
			c.Dropped++
			return now, 0, false
		}
	}
	if w.random.Float64() < from.Loss || w.random.Float64() < to.Loss {
		c.Dropped++
		return now, 0, false
	}
	at = now
	for _, hop := range []struct {
		l    link
		dirs map[byte]*direction
		site byte
	}{{from, w.up, key.Src}, {to, w.down, key.Dst}} {
		if hop.l.RateMbit > 0 {
			d := hop.dirs[hop.site]
			if d == nil {
				d = &direction{}
				hop.dirs[hop.site] = d
			}
			start := at
			if d.busyUntil.After(start) {
				start = d.busyUntil
			}
			limit := hop.l.QueueMs
			if limit == 0 {
				limit = 50
			}
			if start.Sub(at) > time.Duration(limit*float64(time.Millisecond)) {
				c.Dropped++
				return now, 0, false
			}
			d.busyUntil = start.Add(time.Duration(float64(len(p)*8) / hop.l.RateMbit * 1000))
			at = d.busyUntil
		}
		at = at.Add(time.Duration(hop.l.DelayMs * float64(time.Millisecond)))
	}
	c.Packets++
	c.Bytes += uint64(len(p))
	return at, 0, true
}

func (w *wan) write(dev tun.Device) error {
	batch := dev.BatchSize()
	owners := make([]*[]byte, 0, batch)
	bufs := make([][]byte, 0, batch)
	timer := time.NewTimer(time.Hour)
	for {
		owners, bufs = owners[:0], bufs[:0]
		now := time.Now()
		wait := time.Hour
		w.mu.Lock()
		for len(w.pending) > 0 && len(bufs) < batch {
			if d := w.pending[0].at.Sub(now); d > 0 {
				wait = d
				break
			}
			q := heap.Pop(&w.pending).(queued)
			owners = append(owners, q.buf)
			bufs = append(bufs, (*q.buf)[:headroom+q.n])
		}
		w.mu.Unlock()
		if len(bufs) > 0 {
			// A packet to a site that just went away is refused by the kernel; that is a loss, not a failure.
			_, _ = dev.Write(bufs, headroom)
			for _, b := range owners {
				w.pool.Put(b)
			}
			continue
		}
		timer.Reset(wait)
		select {
		case <-w.wake:
		case <-timer.C:
		}
	}
}

// fragmentationNeeded is the ICMP message a router sends for a packet too big for its next line: nil when the
// packet is itself ICMP.
func fragmentationNeeded(p []byte, mtu int) []byte {
	if p[9] == 1 {
		return nil
	}
	quoted := p[:min(len(p), 28)]
	m := make([]byte, 28+len(quoted))
	m[0], m[8], m[9] = 0x45, 64, 1
	binary.BigEndian.PutUint16(m[2:], uint16(len(m)))
	copy(m[12:16], []byte{198, 19, 0, 1})
	copy(m[16:20], p[12:16])
	binary.BigEndian.PutUint16(m[10:], checksum(m[:20]))
	m[20], m[21] = 3, 4
	binary.BigEndian.PutUint16(m[26:], uint16(mtu))
	copy(m[28:], quoted)
	binary.BigEndian.PutUint16(m[22:], checksum(m[20:]))
	return m
}

func checksum(b []byte) uint16 {
	var sum uint32
	for i := 0; i+1 < len(b); i += 2 {
		sum += uint32(binary.BigEndian.Uint16(b[i:]))
	}
	if len(b)%2 == 1 {
		sum += uint32(b[len(b)-1]) << 8
	}
	for sum > 0xffff {
		sum = sum>>16 + sum&0xffff
	}
	return ^uint16(sum)
}
