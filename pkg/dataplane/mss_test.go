package dataplane

import (
	"bytes"
	"context"
	"encoding/binary"
	"io"
	"net/netip"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
)

// A stock WireGuard app whose line takes 1280 bytes: everything a copy sends either way has to fit, since what the app
// does with a packet that does not is out of our hands.
func TestAProfileDevicesConnectionsFitASmallLine(t *testing.T) {
	const largest = 1280 - 40 - 8 // IPv6 and UDP
	for name, dials := range map[string]func(*triangle) (*Device, string){
		"the device connects": func(tr *triangle) (*Device, string) { return tr.d.dev, meshAddr },
		"a node connects":     func(tr *triangle) (*Device, string) { return tr.n.dev, deviceAddr },
		"to the gateway":      func(tr *triangle) (*Device, string) { return tr.d.dev, gwAddr },
		"from the gateway":    func(tr *triangle) (*Device, string) { return tr.g.dev, deviceAddr },
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			all := []acl.CompiledFilterRule{rule(meshAddr, acl.ProtocolALL, 0, acl.ActionAccept)}
			tr := newTriangle(t, devicePolicy(deviceAddr, all, all), true)
			line := newTap(t, tr.d.port, tr.g.port)
			gateway := line.entry(tr.g, false)
			gateway.AllowedIPs = []netip.Prefix{netip.MustParsePrefix("100.64.0.0/10")}
			gateway.PresharedKey = testPSK
			gateway.PersistentKeepalive = 1 // the gateway learns the device's address from it
			if err := tr.d.dev.SetPeers([]Peer{gateway}); err != nil {
				t.Fatal(err)
			}
			for _, n := range []*testNode{tr.g, tr.n, tr.d} {
				listenEcho(t, n.dev, 9999)
			}
			from, to := dials(tr)
			if err := echoWithin(t, from, to+":9999", 12*time.Second); err != nil {
				t.Fatal(err)
			}
			copyBothWays(t, from, to+":9999")
			line.mu.Lock()
			defer line.mu.Unlock()
			for _, n := range []*testNode{tr.d, tr.g} {
				if most := line.most[int(n.port)]; most > largest || most < 1000 {
					t.Errorf("the largest datagram from %s is %d bytes", n.addr, most)
				}
			}
		})
	}
}

func copyBothWays(t *testing.T, from *Device, address string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	c, err := from.DialContext(ctx, "tcp", address)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(10 * time.Second))
	sent := bytes.Repeat([]byte("photo"), 20000)
	go func() { _, _ = c.Write(append([]byte{ModeByteEcho}, sent...)) }()
	got := make([]byte, len(sent))
	if _, err := io.ReadFull(c, got); err != nil || !bytes.Equal(got, sent) {
		t.Fatalf("the copy came back changed: %v", err)
	}
}

func TestLoweringTheSegmentSizeKeepsTheChecksum(t *testing.T) {
	sum := func(b []byte) (s uint32) {
		for i := 0; i+1 < len(b); i += 2 {
			s += uint32(binary.BigEndian.Uint16(b[i:]))
		}
		for s>>16 != 0 {
			s = s&0xffff + s>>16
		}
		return s
	}
	segment := func(options ...byte) []byte {
		b := make([]byte, 20, 20+len(options))
		binary.BigEndian.PutUint16(b, 50000)
		binary.BigEndian.PutUint16(b[2:], 445)
		b[12], b[13] = byte(20+len(options))/4<<4, byte(acl.TCPSyn)
		b = append(b, options...)
		binary.BigEndian.PutUint16(b[16:], ^uint16(sum(b)))
		return b
	}
	for name, c := range map[string]struct {
		options []byte
		at      int // where the size is, 0 when there is none
		want    uint16
	}{
		"first":              {[]byte{2, 4, 0x05, 0xb4, 4, 2, 1, 0}, 22, 1160},
		"at an odd place":    {[]byte{1, 2, 4, 0x05, 0xb4, 0, 0, 0}, 23, 1160},
		"already small":      {[]byte{2, 4, 0x02, 0x18}, 22, 536},
		"none":               {[]byte{4, 2, 0, 0}, 0, 0},
		"length of nothing":  {[]byte{3, 0, 2, 4, 0xff, 0xff, 0, 0}, 24, 0xffff},
		"runs past the end":  {[]byte{3, 40, 0, 0}, 0, 0},
		"cut in the middle":  {[]byte{1, 1, 2, 4}, 0, 0},
		"after the end mark": {[]byte{0, 2, 4, 0xff, 0xff, 0, 0, 0}, 23, 0xffff},
	} {
		b := segment(c.options...)
		lowerMSS(b, 1160)
		if c.at != 0 && binary.BigEndian.Uint16(b[c.at:]) != c.want {
			t.Errorf("%s: %d, want %d", name, binary.BigEndian.Uint16(b[c.at:]), c.want)
		}
		if sum(b) != 0xffff {
			t.Errorf("%s: the checksum is wrong", name)
		}
	}
}

func FuzzClampSegments(f *testing.F) {
	f.Add([]byte{0x45, 0, 0, 44, 0, 0, 0, 0, 64, 6, 0, 0, 100, 64, 0, 3, 100, 64, 0, 2,
		0, 1, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0x60, 2, 0, 0, 0, 0, 0, 0, 2, 4, 5, 0xb4})
	table := NewForwardTable()
	table.AddDevice(netip.MustParseAddr(deviceAddr), acl.NewNetstackFilter())
	tun := &filteredTUN{}
	tun.forward.Store(table)
	f.Fuzz(func(_ *testing.T, b []byte) { tun.clampSegments(b) })
}
