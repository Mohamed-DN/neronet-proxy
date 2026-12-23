package meshnode

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/netip"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
)

// Things of the home network (ADR 0058). A printer or a camera runs no NeroNet, so a node beside it opens one port on
// its own overlay address and passes each connection on. Nothing else of that network is reachable, and who may use the
// port is the service's list, like for any program of this node (ADR 0053).
//
// The control plane says which thing; whoever runs the node says, on the machine, which networks it may ever name. A
// control plane in the wrong hands cannot turn a node into a way into a network nobody offered.

// LANCapability tells the control plane that this node can pass connections on to its own network.
const LANCapability = "lan-share-v1"

const (
	// maxLANShares bounds the things of one node, maxLANConns the open connections to one thing.
	maxLANShares = 64
	maxLANConns  = 128

	lanDialTime   = 5 * time.Second
	lanCheckEvery = 5 * time.Minute
	// lanIdle ends a connection nothing passed through: the device at the other end may be long gone.
	lanIdle = 30 * time.Minute
)

// The states of a thing, as the console shows them.
const (
	lanAnswers    = "answers"
	lanNoAnswer   = "no_answer"
	lanPortInUse  = "port_in_use"
	lanNotOffered = "not_offered"
)

// LANNetworksFromEnv reads SOVEREIGN_LAN_NETWORKS, the networks whose things this node may open: private IPv4 networks
// in CIDR form, separated by commas. Empty, the default, is none.
func LANNetworksFromEnv() ([]netip.Prefix, error) {
	return ParseLANNetworks(os.Getenv("SOVEREIGN_LAN_NETWORKS"))
}

// ParseLANNetworks reads a list of private IPv4 networks.
func ParseLANNetworks(list string) ([]netip.Prefix, error) {
	var out []netip.Prefix
	for _, text := range strings.Split(list, ",") {
		if text = strings.TrimSpace(text); text == "" {
			continue
		}
		p, err := netip.ParsePrefix(text)
		if err != nil {
			return nil, fmt.Errorf("SOVEREIGN_LAN_NETWORKS: %q is not a network such as 192.168.1.0/24", text)
		}
		p = p.Masked()
		// A network that starts in 10/8, 172.16/12 or 192.168/16 and is no larger lies in it.
		if !p.Addr().Is4() || !p.Addr().IsPrivate() || p.Bits() < privateBits(p.Addr()) {
			return nil, fmt.Errorf("SOVEREIGN_LAN_NETWORKS: %s is not a private IPv4 network", p)
		}
		out = append(out, p)
	}
	if len(out) > 16 {
		return nil, errors.New("SOVEREIGN_LAN_NETWORKS: at most 16 networks")
	}
	return out, nil
}

func privateBits(a netip.Addr) int {
	switch a.As4()[0] {
	case 10:
		return 8
	case 172:
		return 12
	default:
		return 16
	}
}

func withLAN(c control.CapabilityDesc, networks []netip.Prefix) control.CapabilityDesc {
	if len(networks) == 0 {
		return c
	}
	c.Capabilities = append(slices.Clone(c.Capabilities), LANCapability)
	for _, n := range networks {
		c.LANNetworks = append(c.LANNetworks, n.String())
	}
	return c
}

// lanShares holds the opened ports. A nil one opens nothing.
type lanShares struct {
	networks []netip.Prefix
	listen   func(network, address string) (net.Listener, error)
	self     netip.Addr
	dial     func(ctx context.Context, network, address string) (net.Conn, error)

	mu     sync.Mutex
	closed bool
	open   map[control.LANShare]*lanShare
	state  map[control.LANShare]string
	kick   chan struct{}
}

func newLANShares(networks []netip.Prefix, self netip.Addr, listen func(string, string) (net.Listener, error)) *lanShares {
	if len(networks) == 0 {
		return nil
	}
	return &lanShares{
		networks: networks, listen: listen, self: self, dial: (&net.Dialer{Timeout: lanDialTime}).DialContext,
		open: map[control.LANShare]*lanShare{}, state: map[control.LANShare]string{}, kick: make(chan struct{}, 1),
	}
}

func (l *lanShares) offered(s control.LANShare) bool {
	a, err := netip.ParseAddr(s.Host)
	return err == nil && s.Port != 0 && s.HostPort != 0 && slices.ContainsFunc(l.networks, func(n netip.Prefix) bool { return n.Contains(a) })
}

// keep closes what wanted no longer names, with the connections through it. Called before a document's policy is in
// force, because without the thing the port has no list of people either.
func (l *lanShares) keep(wanted []control.LANShare) {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	for s, share := range l.open {
		if !slices.Contains(wanted, s) {
			share.close()
			delete(l.open, s)
		}
	}
	for s := range l.state {
		if !slices.Contains(wanted, s) {
			delete(l.state, s)
		}
	}
}

// add opens what is not open yet. Called once the document's policy is in force.
func (l *lanShares) add(wanted []control.LANShare) {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, s := range wanted[:min(len(wanted), maxLANShares)] {
		if l.closed || l.open[s] != nil {
			continue
		}
		if !l.offered(s) {
			if l.state[s] != lanNotOffered {
				log.Printf("[SOVEREIGN-NODE] Home network: %s is outside the networks this node offers, not opened", s.Host)
			}
			l.state[s] = lanNotOffered
			continue
		}
		ln, err := l.listen("tcp", netip.AddrPortFrom(l.self, s.Port).String())
		if err != nil {
			if l.state[s] != lanPortInUse {
				log.Printf("[SOVEREIGN-NODE] Home network: port %d cannot be opened: %v", s.Port, err)
			}
			l.state[s] = lanPortInUse
			continue
		}
		share := &lanShare{ln: ln, conns: map[net.Conn]struct{}{}}
		l.open[s] = share
		go share.serve(func(ctx context.Context) (net.Conn, error) { return l.reach(ctx, s) })
		log.Printf("[SOVEREIGN-NODE] Home network: port %d of this node leads to %s port %d", s.Port, s.Host, s.HostPort)
	}
	select {
	case l.kick <- struct{}{}:
	default:
	}
}

// reach connects to the thing and remembers whether it answered.
func (l *lanShares) reach(ctx context.Context, s control.LANShare) (net.Conn, error) {
	c, err := l.dial(ctx, "tcp", net.JoinHostPort(s.Host, fmt.Sprint(s.HostPort)))
	if ctx.Err() != nil {
		return c, cmp.Or(err, ctx.Err())
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.open[s] != nil {
		l.state[s] = lanAnswers
		if err != nil {
			l.state[s] = lanNoAnswer
		}
	}
	return c, err
}

// run looks now and then whether each thing answers, and tries again to open a port that was in use.
func (l *lanShares) run(ctx context.Context, wanted func() []control.LANShare) {
	if l == nil {
		return
	}
	check := time.NewTicker(lanCheckEvery)
	defer check.Stop()
	defer l.close()
	for {
		select {
		case <-ctx.Done():
			return
		case <-l.kick:
		case <-check.C:
			l.add(wanted())
			// add asks for a look, and this is it.
			select {
			case <-l.kick:
			default:
			}
		}
		l.mu.Lock()
		open := make([]control.LANShare, 0, len(l.open))
		for s := range l.open {
			open = append(open, s)
		}
		l.mu.Unlock()
		var wg sync.WaitGroup
		for _, s := range open {
			wg.Go(func() {
				if c, err := l.reach(ctx, s); err == nil {
					_ = c.Close()
				}
			})
		}
		wg.Wait()
	}
}

func (l *lanShares) close() {
	if l == nil {
		return
	}
	l.mu.Lock()
	l.closed = true
	l.mu.Unlock()
	l.keep(nil)
}

func (l *lanShares) states() []control.LANShareState {
	if l == nil {
		return nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	out := make([]control.LANShareState, 0, len(l.state))
	for s, state := range l.state {
		out = append(out, control.LANShareState{Port: s.Port, State: state})
	}
	slices.SortFunc(out, func(a, b control.LANShareState) int { return cmp.Compare(a.Port, b.Port) })
	return out
}

// lanShare is one opened port.
type lanShare struct {
	ln net.Listener

	mu     sync.Mutex
	closed bool
	conns  map[net.Conn]struct{}
}

func (s *lanShare) close() {
	_ = s.ln.Close()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closed = true
	for c := range s.conns {
		_ = c.Close()
	}
}

func (s *lanShare) take(c net.Conn) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || len(s.conns) >= maxLANConns {
		return false
	}
	s.conns[c] = struct{}{}
	return true
}

func (s *lanShare) drop(c net.Conn) {
	_ = c.Close()
	s.mu.Lock()
	delete(s.conns, c)
	s.mu.Unlock()
}

func (s *lanShare) serve(reach func(context.Context) (net.Conn, error)) {
	for {
		c, err := s.ln.Accept()
		if err != nil {
			s.mu.Lock()
			closed := s.closed
			s.mu.Unlock()
			if closed || errors.Is(err, net.ErrClosed) {
				return
			}
			time.Sleep(50 * time.Millisecond)
			continue
		}
		if !s.take(c) {
			_ = c.Close()
			continue
		}
		go func() {
			defer s.drop(c)
			ctx, cancel := context.WithTimeout(context.Background(), lanDialTime)
			thing, err := reach(ctx)
			cancel()
			if err != nil {
				return
			}
			defer func() { _ = thing.Close() }()
			join(c, thing, lanIdle)
		}()
	}
}

// join passes bytes both ways until both sides are done, one fails, or nothing passed for idle.
func join(a, b net.Conn, idle time.Duration) {
	var last atomic.Int64
	last.Store(time.Now().UnixNano())
	var wg sync.WaitGroup
	one := func(dst, src net.Conn) {
		buf := make([]byte, 32<<10)
		for {
			_ = src.SetReadDeadline(time.Now().Add(idle))
			n, err := src.Read(buf)
			if n > 0 {
				last.Store(time.Now().UnixNano())
				_ = dst.SetWriteDeadline(time.Now().Add(idle))
				if _, werr := dst.Write(buf[:n]); werr != nil {
					err = werr
				}
			}
			var late net.Error
			switch {
			case err == nil:
			case errors.Is(err, io.EOF):
				// This side has said everything, and may still be listening.
				if half, ok := dst.(interface{ CloseWrite() error }); ok && half.CloseWrite() == nil {
					return
				}
				_ = dst.Close()
				return
			case errors.As(err, &late) && late.Timeout() && time.Since(time.Unix(0, last.Load())) < idle:
				// Quiet in this direction only, as a long print job is.
			default:
				_ = a.Close()
				_ = b.Close()
				return
			}
		}
	}
	wg.Go(func() { one(a, b) })
	wg.Go(func() { one(b, a) })
	wg.Wait()
}
