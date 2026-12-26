// Package portmap asks the router of a home network to let packets for one UDP port in, with NAT-PMP (RFC 6886) or UPnP.
// Without it a peer behind a carrier's address translation, such as a phone's, can only meet this computer on a relay.
//
// It connects to the default gateway alone, and only when that has a private address. What the gateway says is not
// believed further than that: answers are short, and an address it names has to be a public one.
package portmap

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"time"
)

// Lease is for how long a router is asked to keep the port open, so that nothing stays open after a computer is gone.
const Lease = 2 * time.Hour

// Mapping is a port the router has opened.
type Mapping struct {
	External netip.AddrPort // where packets have to be sent
	Lease    time.Duration
	With     string // the protocol, for the log

	// Release asks the router to close the port again.
	Release func(context.Context) error
}

// ErrInside means that the router's own address is not one at which it is reached from outside.
var ErrInside = errors.New("the router is itself behind another one")

// Unclosed is an error after which the router may still have a port open. Whoever asked has to go on closing it.
type Unclosed struct {
	*Mapping
	Why error
}

func (e *Unclosed) Error() string { return e.Why.Error() }
func (e *Unclosed) Unwrap() error { return e.Why }

// giveBack closes a port that is not wanted because of why, and returns why.
func (m *Mapping) giveBack(ctx context.Context, why error) error {
	if m.Release(ctx) == nil {
		return why
	}
	if m.Lease <= 0 || m.Lease > Lease {
		m.Lease = noEnd
	}
	return &Unclosed{m, why}
}

// noEnd is for how long a port is remembered that the router does not close by itself.
const noEnd = 10 * 365 * 24 * time.Hour

// Refused is the answer of a router that does not open the port.
type Refused struct {
	With string // the protocol
	Code int    // its reason, as the protocol numbers it
	what string
}

func (e *Refused) Error() string {
	return fmt.Sprintf("%s: the router refuses %s, code %d", e.With, e.what, e.Code)
}

// ErrNoRouter means that this computer is not behind a home router, or that nothing there answers.
var ErrNoRouter = errors.New("no router that opens ports")

// link is the way to the router: its address and this computer's in the same network.
type link struct{ router, self netip.Addr }

// Open asks the router to send packets for a UDP port on to the same port of this computer. wanted is the port to ask for
// outside, normally the one of the last mapping; 0 takes port itself. Asking again for a mapping renews it.
func Open(ctx context.Context, port, wanted uint16) (*Mapping, error) {
	l, err := home(defaultRoutes())
	if err != nil {
		return nil, err
	}
	return open(ctx, l, port, wanted)
}

func open(ctx context.Context, l link, port, wanted uint16) (*Mapping, error) {
	if wanted == 0 {
		wanted = port
	}
	m, err := openNATPMP(ctx, l, port, wanted)
	if left := (*Unclosed)(nil); errors.As(err, &left) {
		return nil, err
	}
	if err != nil {
		var err2 error
		if m, err2 = openUPnP(ctx, l, port, wanted); err2 != nil {
			if errors.Is(err, ErrNoRouter) {
				err = nil
			}
			return nil, errors.Join(err, err2)
		}
	}
	if at := m.External; at.Port() == 0 || !public(at.Addr()) {
		return nil, m.giveBack(ctx, fmt.Errorf("%w: it has the address %s", ErrInside, at.Addr()))
	}
	return m, nil
}

// home picks the first route that leads to a home router.
func home(routes []link, err error) (link, error) {
	if err != nil {
		return link{}, err
	}
	for _, l := range routes {
		if l.router.Is4() && l.router.IsPrivate() && l.self.IsPrivate() {
			return l, nil
		}
	}
	return link{}, ErrNoRouter
}

// notPublic are the ranges that netip does not name and in which nobody outside can be reached.
var notPublic = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("100.64.0.0/10"), netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"), netip.MustParsePrefix("198.18.0.0/15"), netip.MustParsePrefix("198.51.100.0/24"), netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"),
}

func public(a netip.Addr) bool {
	if !a.Is4() || !a.IsGlobalUnicast() || a.IsPrivate() {
		return false
	}
	for _, p := range notPublic {
		if p.Contains(a) {
			return false
		}
	}
	return true
}

// address is the IPv4 address in one of those of an interface.
func address(addrs []net.Addr) (netip.Addr, bool) {
	for _, a := range addrs {
		if n, ok := a.(*net.IPNet); ok {
			if ip, ok := netip.AddrFromSlice(n.IP.To4()); ok {
				return ip, true
			}
		}
	}
	return netip.Addr{}, false
}

func seconds(d time.Duration) uint32 { return uint32(d / time.Second) }
