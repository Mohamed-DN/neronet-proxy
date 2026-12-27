package meshnode

import (
	"context"
	"log"
	"net"
	"net/netip"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/sockmark"
)

const (
	netWatchInterval = 2 * time.Second
	// sleptAfter is how much later than due a look may come before the node takes it that the computer slept.
	sleptAfter = 10 * time.Second
	// askEvery renews the outside address; the relays' answers are believed for 3 minutes.
	askEvery = time.Minute
)

// askSoon is when the relays are asked again after a start or a change of network, for the answers that were lost or
// for relays the node did not know yet.
var askSoon = []time.Duration{2 * time.Second, 6 * time.Second, 14 * time.Second}

// networkKey names the network the computer uses to reach the rest of the world: the source address of a packet to a
// distant IPv4 and IPv6 address. Nothing is sent. It is "" with no network. An interface that comes and goes beside it (a
// container bridge) does not change it.
func networkKey() string {
	var parts []string
	for _, far := range []*net.UDPAddr{
		{IP: net.IPv4(192, 0, 2, 1), Port: 9}, {IP: net.ParseIP("2001:db8::1"), Port: 9},
	} {
		c, err := sockmark.DialUDP("udp", nil, far)
		if err != nil {
			continue
		}
		from := c.LocalAddr().(*net.UDPAddr).AddrPort().Addr().Unmap()
		_ = c.Close()
		if isOverlayAddr(from) {
			// Everything goes through the mesh, which says nothing about the network under it.
			return strings.Join(localAddresses(), " ")
		}
		parts = append(parts, from.String())
	}
	return strings.Join(parts, " ")
}

func localAddresses() []string {
	var out []string
	for _, e := range discoverEndpoints(1, "") {
		out = append(out, e.IPAddress)
	}
	sort.Strings(out)
	return out
}

// netWatch notices that the computer is on another network or has slept.
type netWatch struct {
	key     func() string
	last    string
	checked time.Time
	lost    bool
}

// look compares now with the last look and returns why the node has to find its paths again, or "".
func (w *netWatch) look(now time.Time) string {
	key := w.key()
	// Round(0) drops the monotonic reading: on Linux that clock stands still while the computer sleeps.
	now = now.Round(0)
	slept := !w.checked.IsZero() && now.Sub(w.checked) > netWatchInterval+sleptAfter
	w.checked = now
	if key == "" {
		w.lost = w.last != ""
		return ""
	}
	before, lost := w.last, w.lost
	w.last, w.lost = key, false
	switch {
	case before == "":
		return ""
	case before != key:
		return "the network changed"
	case lost:
		return "the network is back"
	case slept:
		return "the computer was asleep"
	}
	return ""
}

// watchNetwork keeps the node's outside address fresh and finds its paths again when the network under it changes, until
// ctx ends.
func (m *netmapManager) watchNetwork(ctx context.Context, client *control.Client) {
	if m.mux == nil {
		return
	}
	w := &netWatch{key: networkKey}
	w.look(time.Now())
	seen := m.sawAddresses(nil)
	start := time.Now()
	go m.askAddress(ctx)
	asked, soon := start, 0
	ticker := time.NewTicker(netWatchInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		seen = m.sawAddresses(seen)
		now := time.Now()
		if why := w.look(now); why != "" {
			log.Printf("[SOVEREIGN-NODE] %s: looking for the paths to every peer again", why)
			if client != nil {
				client.NetworkChanged()
			}
			go m.dev.NetworkChanged()
			m.router.networkChanged()
			// After the Mux has forgotten the old addresses, which the call above does first.
			start, asked, soon = now, time.Time{}, 0
			sleepCtx(ctx, 50*time.Millisecond)
		}
		switch {
		case asked.IsZero(), now.Sub(asked) >= askEvery:
		case soon < len(askSoon) && now.Sub(start) >= askSoon[soon]:
			soon++
		default:
			continue
		}
		asked = now
		// Not here: without DNS it takes seconds, and the next look would take them for sleep.
		go m.askAddress(ctx)
	}
}

func (m *netmapManager) askAddress(ctx context.Context) {
	if m.noEndpoints || m.listenPort == 0 {
		return
	}
	var extra []string
	if m.stunServer != "" {
		extra = append(extra, m.stunServer)
	}
	m.mux.AskAddress(ctx, extra...)
}

// outsideAddresses are the addresses the relays see this node at, as candidates for its peers.
func (m *netmapManager) outsideAddresses(local []control.EndpointDesc) []control.EndpointDesc {
	if m.mux == nil {
		return nil
	}
	known := map[netip.AddrPort]bool{}
	for _, e := range local {
		if ip, err := netip.ParseAddr(e.IPAddress); err == nil {
			known[netip.AddrPortFrom(ip, uint16(e.Port))] = true
		}
	}
	var out []control.EndpointDesc
	for _, a := range withPublishedPort(m.mux.Addresses(), m.publishedPort) {
		if !known[a] {
			known[a] = true
			out = append(out, control.EndpointDesc{
				IPAddress: a.Addr().String(), Port: uint32(a.Port()), Protocol: "udp", IsSTUNDiscovered: true,
			})
		}
	}
	return out
}

// withPublishedPort adds each address with the port that leads to this node's container. Docker sends from the port
// inside the container, which the relays then see and no router forwards.
func withPublishedPort(seen []netip.AddrPort, port uint16) []netip.AddrPort {
	if port == 0 {
		return seen
	}
	out := slices.Clone(seen)
	for _, a := range seen {
		out = append(out, netip.AddrPortFrom(a.Addr(), port))
	}
	return out
}

// addressesKey names what the node would declare now, so that a change of it is told to the control plane at once.
func (h *netmapHolder) addressesKey() string {
	m := h.get()
	if m == nil || m.mux == nil || m.noEndpoints {
		return ""
	}
	var b strings.Builder
	for _, a := range m.mux.Addresses() {
		b.WriteString(a.String() + " ")
	}
	if at, ok := m.mappedAddress(); ok {
		b.WriteString(at.String() + " (opened by the router)")
	}
	return b.String()
}
