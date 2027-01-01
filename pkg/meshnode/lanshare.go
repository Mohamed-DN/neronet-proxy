package meshnode

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"maps"
	"net"
	"net/netip"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
	"github.com/sovereign/proxy/v4/pkg/homenet"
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
	// maxLANConnsFrom is how many of them one device may hold, so that it cannot keep the others out.
	maxLANConnsFrom = 16
	// lanChecks is how many things are looked at together.
	lanChecks = 4

	lanDialTime   = 5 * time.Second
	lanCheckEvery = 5 * time.Minute
	// lanPortEvery is the time between two tries to open a port that was in use, also by connections that just ended.
	lanPortEvery = 10 * time.Second
	// lanPortWait is how long such a port is not reported: connections that ended here hold it for a minute, and the
	// console gives a service another port when something else has it.
	lanPortWait = 90 * time.Second
	// lanIdle ends a connection nothing passed through: the device at the other end may be long gone.
	lanIdle = 30 * time.Minute
	// lanQuiet is how long a connection is quiet before its device may lose it to a new one of its own: a phone that
	// switched the tunnel off says goodbye to nothing. It is also what is left to a connection when one side has
	// said everything.
	lanQuiet = time.Minute
	// A device that says nothing for lanAskAfter is asked every lanAskEvery whether it is still there, and has gone after
	// lanUnanswered questions: ten minutes in all, so a session outlives a laptop that is closed for a moment. A file
	// server keeps files locked for as long as we hold on, and there it is two minutes, also in the middle of an answer:
	// a device takes at once what it asked of one. Of another service it may not, as with a film that is paused.
	lanAskAfter      = 6 * time.Minute
	lanAskEvery      = time.Minute
	lanFilesAskAfter = time.Minute
	lanFilesAskEvery = 15 * time.Second
	lanUnanswered    = 4
	lanFilesPort     = 445
)

// The states of a thing, as the console shows them.
const (
	lanAnswers    = "answers"
	lanNoAnswer   = "no_answer"
	lanPortInUse  = "port_in_use"
	lanNotOffered = "not_offered"
)

// LANNetworksFromEnv reads SOVEREIGN_LAN_NETWORKS, the networks whose things this node may open: private IPv4 networks
// in CIDR form, separated by commas, or "auto" for the one this machine is in. Empty, the default, is none.
//
// SOVEREIGN_LAN_AUTO=false says that the network this process sees is one of containers, not the home: "auto" would
// offer the programs beside it.
func LANNetworksFromEnv() ([]netip.Prefix, error) {
	list := os.Getenv("SOVEREIGN_LAN_NETWORKS")
	if strings.TrimSpace(list) != "auto" {
		return ParseLANNetworks(list)
	}
	if strings.TrimSpace(os.Getenv("SOVEREIGN_LAN_AUTO")) == "false" {
		log.Printf("[LAN] SOVEREIGN_LAN_NETWORKS=auto cannot find the home network from inside this container, so none is open: name it, as in 192.168.7.0/24")
		return nil, nil
	}
	// After a power cut the machine can be up before the router: there is nobody to talk to until then anyway.
	for wait := 0; homenet.Address() == "" && wait < 60; wait++ {
		time.Sleep(2 * time.Second)
	}
	found := homenet.Network()
	if found == "" {
		log.Printf("[LAN] this machine is in no private network, so there is none to open")
	} else {
		log.Printf("[LAN] this machine is in %s", found)
	}
	return ParseLANNetworks(found)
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
			return nil, fmt.Errorf("SOVEREIGN_LAN_NETWORKS: %q is not a network such as 192.168.7.0/24", text)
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
	if canWakeLAN() {
		c.Capabilities = append(c.Capabilities, LANWakeCapability, LANWakeNowCapability)
	}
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
	// admits says whether the policy in force lets a device use a port of this node. In TUN mode the port is a socket of
	// the system: a machine beside the node can reach it without passing the tunnel and its filter.
	admits func(device netip.Addr, port uint16) bool
	ask    func(visitor net.Conn, hostPort uint16)
	// own is every address of this machine. The network is offered, not the machine's own programs.
	own func() []netip.Addr
	// around are those of the computer around a container, and what of it may be opened.
	around LANOwn
	// waker wakes what sleeps (lanwake.go), nil where it cannot.
	waker *lanWaker

	mu     sync.Mutex
	closed bool
	wanted []control.LANShare // what the document in force names; only keep and add change it
	open   map[control.LANShare]*lanShare
	// resting are ports whose thing changed: nobody gets in until add says where they lead. They stay open meanwhile,
	// because the connections that ended here hold a closed one for a minute.
	resting map[uint16]*lanShare
	state   map[control.LANShare]string
	// printers are those that answered what they can do (printer.go).
	printers map[control.LANShare]printer
	busy     map[uint16]time.Time // since when a port is in use by something else
	kick     chan struct{}
}

func newLANShares(networks []netip.Prefix, self netip.Addr, listen func(string, string) (net.Listener, error), admits func(netip.Addr, uint16) bool) *lanShares {
	if len(networks) == 0 {
		return nil
	}
	return &lanShares{
		networks: networks, listen: listen, self: self, dial: (&net.Dialer{Timeout: lanDialTime}).DialContext,
		admits: admits, own: machineAddresses, ask: askVisitor,
		open: map[control.LANShare]*lanShare{}, resting: map[uint16]*lanShare{}, state: map[control.LANShare]string{}, printers: map[control.LANShare]printer{}, busy: map[uint16]time.Time{}, kick: make(chan struct{}, 1),
	}
}

func (l *lanShares) offered(s control.LANShare) bool {
	a, err := netip.ParseAddr(s.Host)
	return err == nil && s.Port != 0 && s.HostPort != 0 && l.offers(netip.AddrPortFrom(a, s.HostPort))
}

// offers says whether an address is one thing of a network that this machine opens. The machine itself is none, but for
// the programs that whoever runs it has named.
func (l *lanShares) offers(at netip.AddrPort) bool {
	if l == nil {
		return false
	}
	a := at.Addr()
	mine := slices.Contains(l.own(), a) || slices.Contains(l.around.Addresses, a)
	return (!mine || slices.Contains(l.around.Programs, at)) &&
		slices.ContainsFunc(l.networks, func(n netip.Prefix) bool { return n.Contains(a) && !namesMany(n, a) })
}

// namesMany says whether a is the address of the network itself or of everybody in it.
func namesMany(n netip.Prefix, a netip.Addr) bool {
	return n.Bits() < 31 && (!n.Contains(a.Prev()) || !n.Contains(a.Next()))
}

func askVisitor(c net.Conn, hostPort uint16) {
	after, every, stuck := lanAskAfter, lanAskEvery, time.Duration(0)
	if hostPort == lanFilesPort {
		after, every = lanFilesAskAfter, lanFilesAskEvery
		stuck = after + lanUnanswered*every
	}
	if !dataplane.EndWhenGone(c, after, every, lanUnanswered, stuck) {
		log.Printf("[SOVEREIGN-NODE] Home network: a device that goes away is not noticed on port %d, its connection stays for %v", hostPort, lanIdle)
	}
}

func machineAddresses() []netip.Addr {
	addrs, _ := net.InterfaceAddrs()
	var own []netip.Addr
	for _, a := range addrs {
		if p, err := netip.ParsePrefix(a.String()); err == nil {
			own = append(own, p.Addr().Unmap())
		}
	}
	return own
}

// keep closes what wanted no longer names, with the connections through it. Called before a document's policy is in
// force, because without the thing the port has no list of people either.
func (l *lanShares) keep(wanted []control.LANShare) {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.wanted = slices.DeleteFunc(slices.Clone(l.wanted), func(s control.LANShare) bool { return !slices.Contains(wanted, s) })
	for s, share := range l.open {
		if slices.Contains(wanted, s) {
			continue
		}
		delete(l.open, s)
		if slices.ContainsFunc(wanted, func(w control.LANShare) bool { return w.Port == s.Port }) {
			share.rest()
			l.resting[s.Port] = share
		} else {
			share.close()
		}
	}
	if len(wanted) == 0 {
		l.closeRestingLocked()
	}
	for s := range l.state {
		if !slices.Contains(wanted, s) {
			delete(l.state, s)
			delete(l.printers, s)
		}
	}
	for port := range l.busy {
		if !slices.ContainsFunc(wanted, func(w control.LANShare) bool { return w.Port == port }) {
			delete(l.busy, port)
		}
	}
}

func (l *lanShares) closeRestingLocked() {
	for port, share := range l.resting {
		share.close()
		delete(l.resting, port)
	}
}

// known are the things that the document in force names.
func (l *lanShares) known() func(netip.Addr) bool {
	hosts := map[string]bool{}
	for _, s := range l.wanted {
		hosts[s.Host] = true
	}
	return func(a netip.Addr) bool { return hosts[a.String()] }
}

// add opens what is not open yet, and ends the connections of devices the policy no longer lets in: its filter only
// stops their packets. Called once the document's policy is in force.
func (l *lanShares) add(wanted []control.LANShare) {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.wanted = slices.Clone(wanted[:min(len(wanted), maxLANShares)])
	l.waker.forget(l.known())
	for _, share := range l.open {
		share.sweep()
	}
	l.openLocked()
	l.closeRestingLocked()
}

// openLocked opens what is wanted and not open yet. Callers hold mu, so nothing that keep has taken away comes back.
func (l *lanShares) openLocked() {
	opened := false
	for _, s := range l.wanted {
		if l.closed || l.open[s] != nil {
			continue
		}
		if !l.offered(s) {
			if l.state[s] != lanNotOffered {
				log.Printf("[SOVEREIGN-NODE] Home network: %s is not an address this node offers, not opened", s.Host)
			}
			l.state[s] = lanNotOffered
			continue
		}
		share := l.resting[s.Port]
		if share == nil {
			ln, err := l.listen("tcp", netip.AddrPortFrom(l.self, s.Port).String())
			if err != nil {
				if l.state[s] != lanPortInUse {
					log.Printf("[SOVEREIGN-NODE] Home network: port %d cannot be opened: %v", s.Port, err)
				}
				if l.busy[s.Port].IsZero() {
					l.busy[s.Port] = time.Now()
				}
				l.state[s] = lanPortInUse
				continue
			}
			share = &lanShare{ln: ln, conns: map[*lanConn]struct{}{}, admits: func(a netip.Addr) bool { return l.admits(a, s.Port) }}
			go share.serve()
		}
		delete(l.resting, s.Port)
		delete(l.busy, s.Port)
		share.lead(func(c net.Conn) { l.ask(c, s.HostPort) }, func(ctx context.Context) (net.Conn, error) { return l.visit(ctx, s) })
		l.open[s] = share
		delete(l.state, s)
		opened = true
		log.Printf("[SOVEREIGN-NODE] Home network: port %d of this node leads to %s port %d", s.Port, s.Host, s.HostPort)
	}
	if !opened {
		return
	}
	select {
	case l.kick <- struct{}{}:
	default:
	}
}

// visit is reach for somebody who opened the thing: what sleeps is woken.
func (l *lanShares) visit(ctx context.Context, s control.LANShare) (net.Conn, error) {
	first, cancel := context.WithTimeout(ctx, lanDialTime)
	defer cancel()
	c, err := l.reach(first, s)
	host, bad := netip.ParseAddr(s.Host)
	if err == nil || bad != nil || !s.Wake || !l.waker.knows(host) {
		return c, err
	}
	ctx, stop := context.WithTimeout(ctx, lanWakeTime)
	defer stop()
	return l.waker.up(ctx, host, func(ctx context.Context) (net.Conn, error) { return l.reach(ctx, s) })
}

// reach connects to the thing and remembers whether it answered.
func (l *lanShares) reach(ctx context.Context, s control.LANShare) (net.Conn, error) {
	c, err := l.dial(ctx, "tcp", net.JoinHostPort(s.Host, fmt.Sprint(s.HostPort)))
	if ctx.Err() != nil {
		return c, cmp.Or(err, ctx.Err())
	}
	if host, bad := netip.ParseAddr(s.Host); err == nil && bad == nil {
		l.waker.learn(host)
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

// run looks whether each thing answers, once when it is opened and then now and then, and tries again to open a port
// that was in use.
func (l *lanShares) run(ctx context.Context) {
	if l == nil {
		return
	}
	check := time.NewTicker(lanCheckEvery)
	defer check.Stop()
	again := time.NewTicker(lanPortEvery)
	defer again.Stop()
	silent := time.NewTicker(printerSilentEvery)
	defer silent.Stop()
	defer l.close()
	for {
		all, printers := false, false
		select {
		case <-ctx.Done():
			return
		case <-l.kick:
		case <-check.C:
			all = true
		case <-silent.C:
			printers = true
		case <-again.C:
		}
		l.mu.Lock()
		if all || slices.Contains(slices.Collect(maps.Values(l.state)), lanPortInUse) {
			l.openLocked()
		}
		var look []control.LANShare
		for s := range l.open {
			// Somebody who adds a printer and switches it on then waits for it in front of the list.
			if all || l.state[s] == "" || printers && s.HostPort == printerPort && l.state[s] == lanNoAnswer {
				look = append(look, s)
			}
		}
		l.mu.Unlock()
		var wg sync.WaitGroup
		turn := make(chan struct{}, lanChecks)
		for _, s := range look {
			turn <- struct{}{}
			wg.Go(func() {
				defer func() { <-turn }()
				if c, err := l.reach(ctx, s); err == nil {
					_ = c.Close()
					l.lookAtPrinter(ctx, s)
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
		if state == lanPortInUse && time.Since(l.busy[s.Port]) < lanPortWait {
			continue
		}
		host, _ := netip.ParseAddr(s.Host)
		out = append(out, control.LANShareState{Port: s.Port, State: state, Wakes: s.Wake && l.waker.knows(host)})
	}
	slices.SortFunc(out, func(a, b control.LANShareState) int { return cmp.Compare(a.Port, b.Port) })
	return out
}

// lanShare is one opened port.
type lanShare struct {
	ln     net.Listener
	admits func(device netip.Addr) bool

	mu     sync.Mutex
	closed bool
	ask    func(net.Conn)                          // has the visitor's side end when its device is gone
	reach  func(context.Context) (net.Conn, error) // connects to the thing; nil while the port rests
	conns  map[*lanConn]struct{}
}

// lead says where the port leads from now on.
func (s *lanShare) lead(ask func(net.Conn), reach func(context.Context) (net.Conn, error)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ask, s.reach = ask, reach
}

// rest ends every connection and lets nobody in, and keeps the port.
func (s *lanShare) rest() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.reach = nil
	for c := range s.conns {
		s.endLocked(c)
	}
}

// lanConn is one connection through the port. Both its ends are closed together, by whoever takes it out of conns.
type lanConn struct {
	visitor net.Conn
	thing   net.Conn // nil until the thing answered; the lock of the lanShare guards it
	device  netip.Addr
	last    atomic.Int64 // when something passed, in Unix nanoseconds
	// ctx ends with the connection, so that nothing is woken for a device that may not use it any more.
	ctx  context.Context
	stop context.CancelFunc
	// reach is where the port led when the connection came.
	reach func(context.Context) (net.Conn, error)
}

func newLANConn(visitor net.Conn, device netip.Addr) *lanConn {
	c := &lanConn{visitor: visitor, device: device}
	c.ctx, c.stop = context.WithCancel(context.Background())
	c.last.Store(time.Now().UnixNano())
	return c
}

func (c *lanConn) quiet() time.Duration { return time.Since(time.Unix(0, c.last.Load())) }

func (s *lanShare) close() {
	_ = s.ln.Close()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closed = true
	for c := range s.conns {
		s.endLocked(c)
	}
}

// endLocked closes a connection and frees its place. Callers hold mu.
func (s *lanShare) endLocked(c *lanConn) {
	delete(s.conns, c)
	c.stop()
	_ = c.visitor.Close()
	if c.thing != nil {
		_ = c.thing.Close()
	}
}

func (s *lanShare) end(c *lanConn) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.endLocked(c)
}

// take gives a connection a place, or returns nil. It asks the policy under the lock that sweep holds too: a connection
// that a new policy refuses is ended by one of the two.
func (s *lanShare) take(visitor net.Conn) *lanConn {
	from, err := netip.ParseAddrPort(visitor.RemoteAddr().String())
	if err != nil {
		return nil
	}
	c := newLANConn(visitor, from.Addr().Unmap())
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.reach == nil || !s.admits(c.device) {
		return nil
	}
	c.reach = s.reach
	held := 0
	var quietest *lanConn
	for o := range s.conns {
		if o.device != c.device {
			continue
		}
		held++
		if quietest == nil || o.last.Load() < quietest.last.Load() {
			quietest = o
		}
	}
	if held >= maxLANConnsFrom {
		if quietest.quiet() < lanQuiet {
			return nil
		}
		s.endLocked(quietest)
	}
	if len(s.conns) >= maxLANConns {
		return nil
	}
	s.conns[c] = struct{}{}
	return c
}

// joined adds the connection to the thing. It says no when the visitor's was ended meanwhile.
func (s *lanShare) joined(c *lanConn, thing net.Conn) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.conns[c]; !ok {
		_ = thing.Close()
		return false
	}
	c.thing = thing
	return true
}

// sweep ends the connections of devices that may not use the port any more.
func (s *lanShare) sweep() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for c := range s.conns {
		if !s.admits(c.device) {
			s.endLocked(c)
		}
	}
}

func (s *lanShare) serve() {
	for {
		visitor, err := s.ln.Accept()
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
		c := s.take(visitor)
		if c == nil {
			_ = visitor.Close()
			continue
		}
		s.mu.Lock()
		ask := s.ask
		s.mu.Unlock()
		ask(visitor)
		go func() {
			defer s.end(c)
			thing, err := c.reach(c.ctx)
			if err == nil && s.joined(c, thing) {
				c.pass(thing, lanIdle, lanQuiet)
			}
		}()
	}
}

// pass moves bytes both ways until both sides are done, one fails, or nothing passed for idle. Once one side has said
// everything, half takes the place of idle.
func (c *lanConn) pass(thing net.Conn, idle, half time.Duration) {
	var limit atomic.Int64
	limit.Store(int64(idle))
	var wg sync.WaitGroup
	one := func(dst, src net.Conn) {
		buf := make([]byte, 32<<10)
		for {
			// A look at least every half, because the limit can become shorter meanwhile.
			_ = src.SetReadDeadline(time.Now().Add(min(idle, half)))
			n, err := src.Read(buf)
			if n > 0 {
				c.last.Store(time.Now().UnixNano())
				_ = dst.SetWriteDeadline(time.Now().Add(time.Duration(limit.Load())))
				if _, werr := dst.Write(buf[:n]); werr != nil {
					err = werr
				}
			}
			var late net.Error
			switch {
			case err == nil:
			case errors.Is(err, io.EOF):
				// This side has said everything, and may still be listening.
				limit.Store(int64(half))
				if end, ok := dst.(interface{ CloseWrite() error }); ok && end.CloseWrite() == nil {
					return
				}
				_ = dst.Close()
				return
			case errors.As(err, &late) && late.Timeout() && c.quiet() < time.Duration(limit.Load()):
				// Quiet in this direction only, as a long print job is, or not for long enough.
			default:
				_ = c.visitor.Close()
				_ = thing.Close()
				return
			}
		}
	}
	wg.Go(func() { one(c.visitor, thing) })
	wg.Go(func() { one(thing, c.visitor) })
	wg.Wait()
}
