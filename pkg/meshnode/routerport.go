package meshnode

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"log"
	"net/netip"
	"slices"
	"sync"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/portmap"
)

const (
	// routerRenew is how often a port that the router opened is asked for again. It is far less than the lease, because a
	// router that was without power has forgotten the port and this computer, on another plug, saw nothing of it.
	routerRenew = 5 * time.Minute
	// routerRetry and routerRetryMax are the waits after a router that did not open the port.
	routerRetry    = 30 * time.Second
	routerRetryMax = time.Hour
	// routerAnswer is how long one try may take, and routerGoodbye the last one, which closes the port.
	routerAnswer  = 15 * time.Second
	routerGoodbye = 2 * time.Second
	// routerOwed is how many ports at routers of other networks are remembered to be closed.
	routerOwed = 4
)

// RouterPortCapability tells the control plane that this node can ask its router.
const RouterPortCapability = "router-port-v1"

// routerPort keeps a UDP port of the home router open for this node's WireGuard port, while an administrator wants that.
// A nil one never asks.
type routerPort struct {
	open func(ctx context.Context, port, wanted uint16) (*portmap.Mapping, error)
	port func() uint16
	wake chan struct{} // something below changed

	mu    sync.Mutex
	on    bool
	moved bool // to another network: what was opened there is not ours to use here
	now   *portmap.Mapping
	owed  []openedPort // to be closed at the end, now among them
	state control.RouterPortState
}

func newRouterPort(port func() uint16) *routerPort {
	return &routerPort{open: portmap.Open, port: port, wake: make(chan struct{}, 1), state: control.RouterPortState{State: "asking"}}
}

// address is where the router takes packets for this node, or the zero value.
func (r *routerPort) address() netip.AddrPort {
	if r == nil {
		return netip.AddrPort{}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.now == nil {
		return netip.AddrPort{}
	}
	return r.now.External
}

// report is what the console shows, nothing while it is off.
func (r *routerPort) report() *control.RouterPortState {
	if r == nil {
		return nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.on {
		return nil
	}
	state := r.state
	return &state
}

// want is the administrator's switch.
func (r *routerPort) want(on bool) {
	if r == nil {
		return
	}
	r.mu.Lock()
	changed := r.on != on
	r.on = on
	r.mu.Unlock()
	if changed {
		r.askAgain()
	}
}

// networkChanged forgets the port, which another router had opened, and asks the one that is there now.
func (r *routerPort) networkChanged() {
	if r == nil {
		return
	}
	r.mu.Lock()
	r.now, r.moved = nil, true
	r.state = control.RouterPortState{State: "asking"}
	r.mu.Unlock()
	r.askAgain()
}

// askAgain makes run look now.
func (r *routerPort) askAgain() {
	if r == nil {
		return
	}
	select {
	case r.wake <- struct{}{}:
	default:
	}
}

// openedPort is a port that a router was made to open and that it closes by itself at the time until.
type openedPort struct {
	*portmap.Mapping
	until time.Time
	told  bool // that the router does not close it
}

// owe remembers a port until it is closed. One that was only renewed is remembered once.
func (r *routerPort) owe(m *portmap.Mapping) {
	r.owed = slices.DeleteFunc(r.owed, func(o openedPort) bool { return o.External == m.External })
	r.owed = append(r.owed, openedPort{Mapping: m, until: time.Now().Add(m.Lease)})
	if len(r.owed) > routerOwed {
		r.owed = r.owed[1:]
	}
}

// close asks for every port that a router may still have open for this node to be closed, also one this node no longer uses:
// the router may have been busy, or the network have changed and come back. It says whether one is left to try again.
func (r *routerPort) close(ctx context.Context) (left bool) {
	r.mu.Lock()
	r.now, r.state = nil, control.RouterPortState{State: "asking"}
	owed := r.owed
	r.owed = nil
	r.mu.Unlock()

	bye, cancel := context.WithTimeout(context.WithoutCancel(ctx), routerGoodbye)
	defer cancel()
	failed := make([]bool, len(owed))
	var all sync.WaitGroup
	for i, o := range owed {
		if !time.Now().Before(o.until) {
			continue
		}
		all.Go(func() {
			if err := o.Release(bye); err != nil {
				failed[i] = true
				if o.told {
					return
				}
				then := "and may keep it open; it is asked again"
				if time.Until(o.until) <= portmap.Lease {
					then = "and does so by itself at " + o.until.Format(time.TimeOnly)
				}
				log.Printf("[SOVEREIGN-NODE] The router did not say that it closed UDP port %d, %s: %v", o.External.Port(), then, err)
				return
			}
			log.Printf("[SOVEREIGN-NODE] The router closed UDP port %d", o.External.Port())
		})
	}
	all.Wait()
	r.mu.Lock()
	defer r.mu.Unlock()
	for i, o := range owed {
		if failed[i] {
			o.told = true
			r.owed = append(r.owed, o)
		}
	}
	return len(r.owed) > 0
}

// run keeps the port open while it is wanted, until ctx ends, and then closes it.
func (r *routerPort) run(ctx context.Context) {
	if r == nil {
		return
	}
	defer r.close(ctx)
	var wanted uint16
	var told string
	failed, unclosed := 0, 0
	for {
		r.mu.Lock()
		on := r.on
		r.moved = false
		r.mu.Unlock()
		if !on {
			var again <-chan time.Time
			if r.close(ctx) {
				again = time.After(min(routerRetry<<min(unclosed, 10), routerRetryMax))
				unclosed++
			}
			told, failed = "", 0
			select {
			case <-ctx.Done():
				return
			case <-r.wake:
				unclosed = 0
			case <-again:
			}
			continue
		}

		try, cancel := context.WithTimeout(ctx, routerAnswer)
		m, err := r.open(try, r.port(), wanted)
		cancel()
		wait := routerRenew
		if err == nil {
			failed, wanted = 0, m.External.Port()
			wait = max(min(wait, m.Lease/2), routerRetry)
		} else {
			failed++
			wait = min(routerRetry<<min(failed-1, 10), routerRetryMax)
		}
		if ctx.Err() == nil {
			if say := r.settle(m, err, failed); say != told {
				told = say
				log.Printf("[SOVEREIGN-NODE] %s", say)
			}
		} else if err == nil {
			r.settle(m, nil, 0) // for close
		}
		select {
		case <-ctx.Done():
			return
		case <-r.wake:
			failed = 0
		case <-time.After(wait):
		}
	}
}

// settle keeps what the router answered and says it in words.
func (r *routerPort) settle(m *portmap.Mapping, err error, failed int) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if left := (*portmap.Unclosed)(nil); errors.As(err, &left) {
		r.owe(left.Mapping)
	}
	if err == nil {
		r.owe(m)
	}
	if r.moved {
		return "The network changed while the router was asked for a port"
	}
	if err == nil {
		r.now = m
		r.state = control.RouterPortState{State: "open", Port: m.External.Port(), With: m.With}
		return fmt.Sprintf("The router opened UDP port %d for this node (%s)", m.External.Port(), m.With)
	}
	// One lost answer does not close a port that was open.
	if r.now == nil || failed > 1 {
		r.now = nil
		r.state = control.RouterPortState{State: "none"}
		var refused *portmap.Refused
		switch {
		case errors.As(err, &refused):
			r.state = control.RouterPortState{State: "refused", With: refused.With, Code: uint16(refused.Code)}
		case errors.Is(err, portmap.ErrInside):
			r.state.State = "inside"
		}
	}
	return fmt.Sprintf("The router did not open a port for this node: %v", err)
}

// mappedAddress is where the router takes packets for this node, once the relays too see the node at that address. A router
// behind another one names an address nobody reaches, and the control plane takes the addresses of a node for the place it
// is in, so the word of the router is not enough.
func (m *netmapManager) mappedAddress() (netip.AddrPort, bool) {
	at := m.router.address()
	return at, at.IsValid() && slices.ContainsFunc(m.mux.Addresses(), func(seen netip.AddrPort) bool { return seen.Addr() == at.Addr() })
}

// mappedEndpoint is that address as a candidate for peers.
func (m *netmapManager) mappedEndpoint() []control.EndpointDesc {
	at, ok := m.mappedAddress()
	if !ok {
		return nil
	}
	return []control.EndpointDesc{{IPAddress: at.Addr().String(), Port: uint32(at.Port()), Protocol: "udp", IsSTUNDiscovered: true}}
}

// wantsRouterPort says whether an open port at the router could help. A node with no address of its own to tell, or whose
// operator told it one, needs none.
func (m *netmapManager) wantsRouterPort() bool {
	return m.mux != nil && !m.noEndpoints && !m.publicEndpoint.Addr().IsValid() && m.port() != 0
}

// behindRouter is the port of this computer that leads to the node.
func (m *netmapManager) behindRouter() uint16 { return cmp.Or(m.publishedPort, m.port()) }

// sawAddresses asks the router again when the relays see this node at another address, which is what a router that was
// restarted, or got another address from its provider, looks like from here.
func (m *netmapManager) sawAddresses(last []netip.Addr) []netip.Addr {
	var now []netip.Addr
	for _, a := range m.mux.Addresses() {
		now = append(now, a.Addr())
	}
	slices.SortFunc(now, netip.Addr.Compare)
	now = slices.Compact(now)
	if len(now) == 0 {
		return last
	}
	if last != nil && !slices.Equal(now, last) {
		m.router.askAgain()
	}
	return now
}
