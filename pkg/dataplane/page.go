package dataplane

import (
	"context"
	"io"
	"net"
	"net/netip"
	"sync"
	"time"

	"gvisor.dev/gvisor/pkg/tcpip"
	"gvisor.dev/gvisor/pkg/waiter"

	"github.com/sovereign/proxy/v4/third_party/gvisor-tcp/gonet"
	"github.com/sovereign/proxy/v4/third_party/gvisor-tcp/tcp"
)

// Web pages over https (ADR 0064), the data plane's part.
//
// A connection to a page ends here, in a stack of its own, and its bytes go to the door, which is another process. Whether
// it may come in is asked of the policy like for any other packet, about the device and the port of the program behind the
// page. It is asked again whenever anything changes, and a connection that is refused then is closed.

// Doorway is the way to the door.
type Doorway struct {
	// May says whether a device may open a page now.
	May func(from netip.Addr, page ServiceAddress) bool
	// Bring opens a connection to the door for a device. A plain one came without https.
	Bring func(ctx context.Context, from netip.Addr, page string, plain bool) (net.Conn, error)
}

const (
	// maxPageFlows bounds the open connections of the door, maxPageFlowsFrom those of one device. A browser holds few:
	// it asks for everything on a page over one.
	maxPageFlows     = 4096
	maxPageFlowsFrom = 128
	// pageIdle is how long a silent connection is believed before the device is asked.
	pageIdle = time.Minute
)

type pageFlow struct {
	from   netip.Addr
	at     netip.AddrPort
	page   string // another one can have the address later
	ctx    context.Context
	cancel context.CancelFunc
	ends   []io.Closer // guarded by the lock of pageFlows
}

type pageFlows struct {
	way *Doorway

	mu    sync.Mutex
	table *ServiceTable
	open  map[*pageFlow]struct{}
}

func (l *pageFlows) mayLocked(from netip.Addr, at netip.AddrPort) (ServiceAddress, bool) {
	s, ok := l.table.Address(at.Addr())
	return s, ok && s.Page != "" && s.answersAt(at.Port()) && l.table.isHere(at.Addr()) && l.way.May(from, s)
}

func (l *pageFlows) take(from netip.Addr, at netip.AddrPort) (*pageFlow, ServiceAddress) {
	l.mu.Lock()
	defer l.mu.Unlock()
	s, ok := l.mayLocked(from, at)
	if !ok || len(l.open) >= maxPageFlows {
		return nil, s
	}
	held := 0
	for c := range l.open {
		if c.from == from {
			held++
		}
	}
	if held >= maxPageFlowsFrom {
		return nil, s
	}
	c := &pageFlow{from: from, at: at, page: s.Page}
	c.ctx, c.cancel = context.WithCancel(context.Background())
	l.open[c] = struct{}{}
	return c, s
}

// join adds an end to a flow, or closes it when the flow was ended meanwhile.
func (l *pageFlows) join(c *pageFlow, end io.Closer) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if _, ok := l.open[c]; !ok {
		_ = end.Close()
		return false
	}
	c.ends = append(c.ends, end)
	return true
}

func (l *pageFlows) endLocked(c *pageFlow) {
	delete(l.open, c)
	c.cancel()
	for _, e := range c.ends {
		_ = e.Close()
	}
	c.ends = nil
}

func (l *pageFlows) end(c *pageFlow) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.endLocked(c)
}

// judge closes what is not allowed any more. With a table it puts that in force first.
func (l *pageFlows) judge(t *ServiceTable) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.table = t
	for c := range l.open {
		if s, ok := l.mayLocked(c.from, c.at); !ok || s.Page != c.page {
			l.endLocked(c)
		}
	}
}

func (l *pageFlows) handleTCP(r *tcp.ForwarderRequest) {
	id := r.ID()
	from, okFrom := netip.AddrFromSlice(id.RemoteAddress.AsSlice())
	at, okAt := netip.AddrFromSlice(id.LocalAddress.AsSlice())
	if !okFrom || !okAt {
		r.Complete(true)
		return
	}
	c, page := l.take(from.Unmap(), netip.AddrPortFrom(at.Unmap(), id.LocalPort))
	if c == nil {
		r.Complete(true)
		return
	}
	ctx, cancel := context.WithTimeout(c.ctx, egressDialTimeout)
	door, err := l.way.Bring(ctx, c.from, page.Page, c.at.Port() != page.At.Port())
	cancel()
	if err != nil || !l.join(c, door) {
		r.Complete(true)
		l.end(c)
		return
	}
	var wq waiter.Queue
	ep, tcpErr := r.CreateEndpoint(&wq)
	if tcpErr != nil {
		r.Complete(true)
		l.end(c)
		return
	}
	r.Complete(false)
	// A device that goes away without a word is noticed, and its place is free again.
	idle, every := tcpip.KeepaliveIdleOption(pageIdle), tcpip.KeepaliveIntervalOption(pageIdle/4)
	_ = ep.SetSockOpt(&idle)
	_ = ep.SetSockOpt(&every)
	ep.SocketOptions().SetKeepAlive(true)
	client := gonet.NewTCPConn(&wq, ep)
	if !l.join(c, client) {
		return
	}
	go func() {
		defer l.end(c)
		var wg sync.WaitGroup
		wg.Go(func() { passOn(door, client) })
		wg.Go(func() { passOn(client, door) })
		wg.Wait()
	}()
}

// SetDoorway gives the device a door, once, before any table names a page.
func (d *Device) SetDoorway(way *Doorway) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed {
		return ErrClosed
	}
	f := d.filter
	s, err := newEgressStack(d.mtu, netip.AddrPort{}, f.enqueueOriginated)
	if err != nil {
		return err
	}
	s.pages = &pageFlows{way: way, open: map[*pageFlow]struct{}{}}
	go func() {
		<-f.done
		s.pages.judge(nil)
	}()
	f.pages.Store(s)
	f.wakeIfDirect()
	return nil
}

// JudgePages asks again for every open connection to a page. For after a change of the policy.
func (d *Device) JudgePages() {
	if s := d.filter.pages.Load(); s != nil {
		s.pages.judge(d.filter.services.Load())
	}
}

// pageWrite takes a packet to a page of this node, and drops it unless the policy lets it in. False is for all others.
func (f *filteredTUN) pageWrite(raw []byte, p Packet, t *ServiceTable) bool {
	s, ok := t.Address(p.Dst)
	if !ok || s.Page == "" || !t.isHere(p.Dst) {
		return false
	}
	meant, fits := t.meant(p)
	stack := f.pageStack()
	if !fits || stack == nil || f.filter != nil && f.filter.Inbound(meant) != nil {
		f.inboundDropped.Add(1)
		return true
	}
	stack.inject(raw)
	return true
}

func (f *filteredTUN) pageStack() *egressStack {
	if r := f.route.Load(); r != nil {
		return r.main.pages.Load()
	}
	return f.pages.Load()
}
