package meshnode

import (
	"errors"
	"fmt"
	"log"
	"net/netip"
	"os"
	"slices"
	"strings"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
)

// Whole home networks, the node's side (ADR 0061). The document names the networks this node carries and who may use
// each, and those that the devices it serves, or it itself, may use behind other nodes.
//
// Carrying one needs a word of its own from whoever runs the machine: SOVEREIGN_LAN_NETWORKS alone lets the console
// open one thing at a time.

// LANNetworkCapability tells the control plane that this node knows whole home networks. It is no consent.
const LANNetworkCapability = "lan-network-v1"

// smallestLANBits is the largest network that is carried whole: 65,536 addresses.
const smallestLANBits = 16

// LANWhole is the consent to carry this machine's networks whole, and what stays closed all the same.
type LANWhole struct {
	Allowed bool
	// Except are addresses of these networks nobody reaches this way. A node in a container cannot know the addresses
	// of the computer around it, so they have to be named.
	Except []netip.Prefix
}

// LANWholeFromEnv reads SOVEREIGN_LAN_WHOLE and SOVEREIGN_LAN_WHOLE_EXCEPT.
func LANWholeFromEnv() (LANWhole, error) {
	return parseLANWhole(os.Getenv("SOVEREIGN_LAN_WHOLE"), os.Getenv("SOVEREIGN_LAN_WHOLE_EXCEPT"))
}

func parseLANWhole(allowed, except string) (LANWhole, error) {
	var w LANWhole
	switch strings.ToLower(strings.TrimSpace(allowed)) {
	case "", "false":
	case "true":
		w.Allowed = true
	default:
		return w, fmt.Errorf("SOVEREIGN_LAN_WHOLE: %q is neither true nor false", allowed)
	}
	for _, text := range strings.Split(except, ",") {
		if text = strings.TrimSpace(text); text == "" {
			continue
		}
		p, err := netip.ParsePrefix(text)
		if a, aerr := netip.ParseAddr(text); aerr == nil {
			p, err = netip.PrefixFrom(a, a.BitLen()), nil
		}
		if err != nil || !p.Addr().Is4() {
			return w, fmt.Errorf("SOVEREIGN_LAN_WHOLE_EXCEPT: %q is not an IPv4 address or network", text)
		}
		w.Except = append(w.Except, p.Masked())
	}
	return w, nil
}

func withLANNetworks(c control.CapabilityDesc, networks []netip.Prefix, whole LANWhole) control.CapabilityDesc {
	c.Capabilities = append(slices.Clone(c.Capabilities), LANNetworkCapability)
	c.LANWhole = whole.Allowed && len(networks) > 0
	return c
}

// lanCarrier is what this machine consented to.
type lanCarrier struct {
	networks []netip.Prefix
	except   []netip.Prefix
	own      func() []netip.Addr
}

func newLANCarrier(networks []netip.Prefix, whole LANWhole) *lanCarrier {
	if !whole.Allowed || len(networks) == 0 {
		return nil
	}
	return &lanCarrier{networks: networks, except: whole.Except, own: machineAddresses}
}

// refused says that an address is not to be reached: one of this machine, one that was named, or no single address.
func (c *lanCarrier) refused(homes []dataplane.LANHome) func(netip.Addr) bool {
	return func(a netip.Addr) bool {
		return slices.Contains(c.own(), a) ||
			slices.ContainsFunc(c.except, func(p netip.Prefix) bool { return p.Contains(a) }) ||
			slices.ContainsFunc(homes, func(h dataplane.LANHome) bool { return h.Real.Contains(a) && namesMany(h.Real, a) })
	}
}

// home reads one network of the document. The control plane chooses among what was offered on this machine, and gives
// it a range of the pool: anywhere else it could cover a device.
func (c *lanCarrier) home(n control.LANNetwork) (dataplane.LANHome, error) {
	h := dataplane.LANHome{Clients: map[netip.Addr][]dataplane.InternetRule{}}
	if c == nil {
		return h, errors.New("this machine does not offer its network whole")
	}
	var err error
	if h.Real, err = netip.ParsePrefix(n.Network); err != nil {
		return h, err
	}
	if h.Mapped, err = mappedRange(n.Mapped); err != nil {
		return h, err
	}
	h.Real = h.Real.Masked()
	if h.Real.Bits() != h.Mapped.Bits() {
		return h, fmt.Errorf("%s and %s are not of one size", n.Network, n.Mapped)
	}
	if !slices.ContainsFunc(c.networks, func(o netip.Prefix) bool { return o.Bits() <= h.Real.Bits() && o.Contains(h.Real.Addr()) }) {
		return h, fmt.Errorf("%s is not offered on this machine", h.Real)
	}
	for _, client := range n.Clients {
		rules := internetRules(client.Rules)
		for _, raw := range client.Addresses {
			if a, err := netip.ParseAddr(raw); err == nil && isOverlayAddr(a) {
				h.Clients[a] = rules
			}
		}
	}
	return h, nil
}

func mappedRange(raw string) (netip.Prefix, error) {
	p, err := netip.ParsePrefix(raw)
	if err != nil {
		return p, err
	}
	if p = p.Masked(); p.Bits() < smallestLANBits || !dataplane.LANPool.Contains(p.Addr()) {
		return p, fmt.Errorf("%s is not a range for a home network", raw)
	}
	return p, nil
}

// lanTable turns a document into what the data plane enforces. kept are the peers in force.
func (c *lanCarrier) lanTable(doc *control.NetmapResponse, served func(control.NetmapPeer) bool) (*dataplane.LANTable, []string) {
	table := &dataplane.LANTable{Devices: map[netip.Addr][]dataplane.LANAccess{}}
	if doc == nil {
		return table, nil
	}
	var refused []string
	for _, n := range doc.Self.LANNetworks {
		h, err := c.home(n)
		if err != nil {
			refused = append(refused, err.Error())
			continue
		}
		table.Homes = append(table.Homes, h)
	}
	if len(table.Homes) > 0 {
		table.Refused = c.refused(table.Homes)
	}
	table.Own = accessOf(doc.Self.LANAccess)
	for _, p := range doc.Peers {
		access := accessOf(p.LANAccess)
		if !p.Profile || len(access) == 0 || !served(p) {
			continue
		}
		for _, raw := range p.AllowedIPs {
			if prefix, err := netip.ParsePrefix(strings.TrimSpace(raw)); err == nil && prefix.IsSingleIP() && prefix.Addr().Is4() {
				table.Devices[prefix.Addr()] = access
			}
		}
	}
	return table, refused
}

func accessOf(in []control.LANAccess) []dataplane.LANAccess {
	var out []dataplane.LANAccess
	for _, a := range in {
		if mapped, err := mappedRange(a.Mapped); err == nil {
			out = append(out, dataplane.LANAccess{Mapped: mapped, Rules: internetRules(a.Rules)})
		}
	}
	return out
}

// installLAN gives the data plane the home networks of the document. Callers hold applyMu.
func (m *netmapManager) installLAN(doc *control.NetmapResponse, kept []dataplane.Peer) {
	if m.setLAN == nil {
		return
	}
	table, refused := m.carrier.lanTable(doc, m.servedDevices(kept))
	if err := m.setLAN(table); err != nil {
		log.Printf("[SOVEREIGN-NODE] Home network: could not be installed, nothing of it is open: %v", err)
		_ = m.setLAN(nil)
		return
	}
	said := strings.Join(refused, "; ")
	if said == "" && len(table.Homes) > 0 {
		var names []string
		for _, h := range table.Homes {
			names = append(names, fmt.Sprintf("%s as %s for %d device(s)", h.Real, h.Mapped, len(h.Clients)))
		}
		said = "open whole: " + strings.Join(names, ", ")
	} else if said != "" {
		said = "not opened: " + said
	}
	if said != m.lanSaid && said != "" {
		log.Printf("[SOVEREIGN-NODE] Home network %s", said)
	}
	m.lanSaid = said
}
