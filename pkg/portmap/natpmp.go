package portmap

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"time"

	"github.com/sovereign/proxy/v4/pkg/sockmark"
)

// natpmpPort is a variable for the tests.
var natpmpPort uint16 = 5351

const (
	natpmpAddress = 0 // what is your outside address
	natpmpUDP     = 1 // open a UDP port
	natpmpAnswer  = 128
)

func openNATPMP(ctx context.Context, l link, port, wanted uint16) (*Mapping, error) {
	c, err := sockmark.DialUDP("udp4", net.UDPAddrFromAddrPort(netip.AddrPortFrom(l.self, 0)), net.UDPAddrFromAddrPort(netip.AddrPortFrom(l.router, natpmpPort)))
	if err != nil {
		return nil, err
	}
	defer c.Close()
	answer, err := askNATPMP(ctx, c, []byte{0, natpmpAddress}, 12)
	if err != nil {
		return nil, err
	}
	outside := netip.AddrFrom4([4]byte(answer[8:12]))

	answer, err = askNATPMP(ctx, c, natpmpRequest(port, wanted, Lease), 16)
	if err != nil {
		return nil, err
	}
	if got := binary.BigEndian.Uint16(answer[8:]); got != port {
		return nil, fmt.Errorf("NAT-PMP: the router opened port %d and not %d", got, port)
	}
	lease := binary.BigEndian.Uint32(answer[12:])
	if lease == 0 || lease > seconds(Lease) {
		_, _ = askNATPMP(ctx, c, natpmpRequest(port, 0, 0), 16)
		return nil, fmt.Errorf("NAT-PMP: asked to open a port for %v, the router says %d seconds", Lease, lease)
	}
	return &Mapping{
		External: netip.AddrPortFrom(outside, binary.BigEndian.Uint16(answer[10:])),
		Lease:    time.Duration(lease) * time.Second,
		With:     "NAT-PMP",
		Release: func(ctx context.Context) error {
			c, err := sockmark.DialUDP("udp4", nil, net.UDPAddrFromAddrPort(netip.AddrPortFrom(l.router, natpmpPort)))
			if err != nil {
				return err
			}
			defer c.Close()
			_, err = askNATPMP(ctx, c, natpmpRequest(port, 0, 0), 16)
			return err
		},
	}, nil
}

func natpmpRequest(port, wanted uint16, lease time.Duration) []byte {
	b := []byte{0, natpmpUDP, 0, 0}
	b = binary.BigEndian.AppendUint16(b, port)
	b = binary.BigEndian.AppendUint16(b, wanted)
	return binary.BigEndian.AppendUint32(b, seconds(lease))
}

// askNATPMP sends a request until it is answered with at least size bytes.
func askNATPMP(ctx context.Context, c *net.UDPConn, request []byte, size int) ([]byte, error) {
	buf := make([]byte, 64)
	for wait := 250 * time.Millisecond; wait <= time.Second; wait *= 2 {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if _, err := c.Write(request); err != nil {
			return nil, ErrNoRouter
		}
		_ = c.SetReadDeadline(time.Now().Add(wait))
		for {
			n, err := c.Read(buf)
			if err != nil {
				var late net.Error
				if errors.As(err, &late) && late.Timeout() {
					break
				}
				return nil, ErrNoRouter // nothing listens there
			}
			if n < 4 || buf[0] != 0 || buf[1] != natpmpAnswer+request[1] {
				continue // an answer to something else
			}
			if code := binary.BigEndian.Uint16(buf[2:]); code != 0 {
				return nil, &Refused{With: "NAT-PMP", Code: int(code), what: "it"}
			}
			if n >= size {
				return buf[:n], nil
			}
		}
	}
	return nil, ErrNoRouter
}
