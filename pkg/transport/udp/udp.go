package udp

import (
	"errors"
	"net"

	"github.com/sovereign/proxy/v4/pkg/sockmark"
	"github.com/sovereign/proxy/v4/pkg/transport"
	"golang.zx2c4.com/wireguard/conn"
)

type bind struct {
	conn.Bind
	cfg transport.Config
}

// Send sends a batch. Where the path takes smaller packets than the interface, Linux refuses the batch as a whole although
// it would cut the same packets sent one by one, so they are sent that way.
func (b *bind) Send(bufs [][]byte, ep conn.Endpoint) error {
	err := b.Bind.Send(bufs, ep)
	if err == nil || len(bufs) < 2 || !tooBigForBatch(err) {
		return err
	}
	for i := range bufs {
		if err := b.Bind.Send(bufs[i:i+1], ep); err != nil {
			return err
		}
	}
	return nil
}

// Open opens the port, or with AnyPort another one when that port cannot be had: another program holds it, or Windows
// has set it aside, which it does with whole ranges for Hyper-V, WSL and Docker. Port 0 is any port.
func (b *bind) Open(port uint16) ([]conn.ReceiveFunc, uint16, error) {
	fns, actual, err := b.open(port)
	if err == nil || port == 0 || !b.cfg.AnyPort {
		return fns, actual, err
	}
	fns, actual, other := b.open(0)
	if other != nil {
		return nil, 0, errors.Join(err, other)
	}
	if b.cfg.Logf != nil {
		b.cfg.Logf("[transport] UDP port %d cannot be opened (%v): using port %d", port, err, actual)
	}
	return fns, actual, nil
}

func (b *bind) open(port uint16) ([]conn.ReceiveFunc, uint16, error) {
	// StdNetBind can report zero on IPv4-only kernels when its IPv6 socket fails.
	// Choose a concrete port first so the actual IPv4 socket remains reportable.
	if port == 0 {
		c, err := net.ListenUDP("udp4", &net.UDPAddr{})
		if err != nil {
			return nil, 0, err
		}
		port = uint16(c.LocalAddr().(*net.UDPAddr).Port)
		_ = c.Close()
	}
	fns, actual, err := b.Bind.Open(port)
	if err == nil {
		allowFragments(b.Bind)
		// Where the system has a way to keep the node's own sockets out of its tunnel (Android's VpnService.protect),
		// the two sockets just opened go through it before the first packet is sent.
		if perr := sockmark.ProtectBind(b.Bind); perr != nil {
			_ = b.Bind.Close()
			return nil, 0, perr
		}
	}
	if actual == 0 && err == nil {
		actual = port
	}
	return fns, actual, err
}

func init() {
	transport.Register(transport.Spec{Name: transport.UDP, New: func(cfg transport.Config) (transport.Transport, error) {
		return &bind{Bind: conn.NewDefaultBind(), cfg: cfg}, nil
	}, ParseEndpoint: func(s string) (conn.Endpoint, error) { return conn.NewDefaultBind().ParseEndpoint(s) }, BatchSize: conn.NewDefaultBind().BatchSize()})
}
