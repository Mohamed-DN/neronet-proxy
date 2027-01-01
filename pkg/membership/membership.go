// Package membership is the owner's signed list of the devices that belong to a network.
//
// The control plane says which peers a node has. A node that trusts the owner's key checks that answer against this
// list, so a control plane that was taken over cannot add a device, exchange a key or hand out an address that the
// owner did not sign (ADR 0047). What it can still do is leave devices out and change rules between listed ones.
package membership

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"regexp"
	"slices"
	"strings"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/sigbundle"
)

// Context is the purpose a list is signed for.
const Context = "neronet/membership/v1"

// Device is one member. Its name is for the person who signs; nodes do not check names.
type Device struct {
	NodeID       string `json:"node_id"`
	Name         string `json:"name,omitempty"`
	PublicKeyHex string `json:"public_key_hex"`
	// Addresses are its own overlay addresses, each a /32 or a /128.
	Addresses []string `json:"addresses"`
	// Routes are the subnets it may carry for others.
	Routes []string `json:"routes,omitempty"`
	// Exit lets others send it their internet traffic.
	Exit bool `json:"exit,omitempty"`
	// Profile is a plain WireGuard device behind a gateway; Gateway may carry the addresses of such devices.
	Profile bool `json:"profile,omitempty"`
	Gateway bool `json:"gateway,omitempty"`
	// VLESSSHA256 is the hash of the id a VLESS device proves itself with, in place of its key.
	VLESSSHA256 string `json:"vless_sha256,omitempty"`
	// Pages are the web pages its door opens over https (ADR 0064).
	Pages []Page `json:"pages,omitempty"`
	// Homes are the things of its home network that may answer from outside at the address they have there (ADR 0067).
	Homes []Home `json:"homes,omitempty"`
}

// Home is one of them: the address and port it has at home, and the port of the device that leads there.
type Home struct {
	At   string `json:"at"`
	Port uint16 `json:"port"`
}

// Page is a web page as the owner knows it: the name people open, where that name leads, and the program behind it.
type Page struct {
	Name string `json:"name"`
	// At is the address of its own in the mesh (ADR 0065).
	At string `json:"at"`
	// Scheme, Address and Keys are as in control.DoorPage.
	Scheme  string   `json:"scheme"`
	Address string   `json:"address"`
	Keys    []string `json:"keys,omitempty"`
	// OtherOrigins lets pages of other names change this one.
	OtherOrigins bool `json:"other_origins,omitempty"`
}

func (p *Page) check() error {
	at, err := netip.ParseAddr(p.At)
	if err != nil || !at.Is4() {
		return fmt.Errorf("page %q: %q is not an address", p.Name, p.At)
	}
	if _, err := netip.ParseAddrPort(p.Address); err != nil || (p.Scheme != "http" && p.Scheme != "https") {
		return fmt.Errorf("page %q: %q %q is no program", p.Name, p.Scheme, p.Address)
	}
	if p.Name == "" || p.Name != plainName(p.Name) {
		return fmt.Errorf("page %q: the name is not written the usual way", p.Name)
	}
	if slices.ContainsFunc(p.Keys, func(k string) bool { return !hex64.MatchString(k) }) {
		return fmt.Errorf("page %q: its key is not usable", p.Name)
	}
	return nil
}

// check refuses what is not a private address and port, or is not written the one way the list compares it.
func (h Home) check() error {
	at, err := netip.ParseAddrPort(h.At)
	if err != nil || !at.Addr().Is4() || !at.Addr().IsPrivate() || at.Port() == 0 || at.String() != h.At || h.Port == 0 {
		return fmt.Errorf("%q behind port %d is not an address and port of a home network", h.At, h.Port)
	}
	return nil
}

// plainName is a name as the lists compare it.
func plainName(name string) string { return strings.ToLower(strings.TrimSuffix(name, ".")) }

// List is what the owner signs. A list with a higher serial replaces the one before it.
type List struct {
	Organization string   `json:"organization"`
	Serial       uint64   `json:"serial"`
	Devices      []Device `json:"devices"`
}

var (
	hex64     = regexp.MustCompile(`^[0-9a-f]{64}$`)
	defaults  = []netip.Prefix{netip.MustParsePrefix("0.0.0.0/0"), netip.MustParsePrefix("::/0")}
	maxSerial = uint64(1) << 53 // the console keeps it as a JSON number
	// overlay are the ranges devices get their own addresses from. A route into them would be a way round Addresses.
	overlay = []netip.Prefix{netip.MustParsePrefix("100.64.0.0/10"), netip.MustParsePrefix("fd7a:115c:a1e0::/48")}
	// homes is the part of it that stands for home networks (ADR 0061). A route may lie in it where no device has an
	// address.
	homes = netip.MustParsePrefix("100.112.0.0/12")
)

// widestHome is the shortest prefix of one home network.
const widestHome = 16

func isHome(p netip.Prefix) bool { return p.Bits() >= widestHome && homes.Contains(p.Addr()) }

// widest is the shortest prefix a route may have: no private network is larger, and two halves are the internet.
func widest(p netip.Prefix) int {
	if p.Addr().Is4() {
		return 8
	}
	return 16
}

func parsePrefixes(in []string) ([]netip.Prefix, error) {
	out := make([]netip.Prefix, 0, len(in))
	for _, raw := range in {
		p, err := netip.ParsePrefix(strings.TrimSpace(raw))
		if err != nil {
			return nil, err
		}
		if p != p.Masked() {
			return nil, fmt.Errorf("%s has bits outside its prefix", raw)
		}
		out = append(out, p)
	}
	return out, nil
}

// Check refuses a list that could be read in two ways: a node id, a key or an address that is there twice.
func (l *List) Check() error {
	if l.Organization == "" || l.Serial == 0 || l.Serial > maxSerial {
		return errors.New("the list needs an organization and a serial")
	}
	seen := map[string]string{}
	once := func(kind, value, device string) error {
		if other, taken := seen[kind+value]; taken {
			return fmt.Errorf("%s %s belongs to both %s and %s", kind, value, other, device)
		}
		seen[kind+value] = device
		return nil
	}
	var carried []netip.Prefix
	carrier := map[netip.Prefix]string{}
	for _, d := range l.Devices {
		if d.NodeID == "" || !hex64.MatchString(d.PublicKeyHex) || (d.VLESSSHA256 != "" && !hex64.MatchString(d.VLESSSHA256)) {
			return fmt.Errorf("device %q has no id or no usable key", d.NodeID)
		}
		if err := errors.Join(once("device", d.NodeID, d.NodeID), once("key", d.PublicKeyHex, d.NodeID)); err != nil {
			return err
		}
		for _, p := range d.Pages {
			if err := errors.Join(p.check(), once("page", p.Name, d.NodeID), once("page at", p.At, d.NodeID)); err != nil {
				return err
			}
		}
		for _, h := range d.Homes {
			if err := errors.Join(h.check(), once("home address", h.At, d.NodeID),
				once("the home address behind port", fmt.Sprintf("%d of %q", h.Port, d.NodeID), d.NodeID)); err != nil {
				return fmt.Errorf("device %q: %w", d.NodeID, err)
			}
		}
		addresses, err := parsePrefixes(d.Addresses)
		if err != nil {
			return fmt.Errorf("device %s: %w", d.NodeID, err)
		}
		for _, a := range addresses {
			if !a.IsSingleIP() {
				return fmt.Errorf("device %s: %s is not one address", d.NodeID, a)
			}
			if err := once("address", a.String(), d.NodeID); err != nil {
				return err
			}
		}
		routes, err := parsePrefixes(d.Routes)
		if err != nil {
			return fmt.Errorf("device %s: %w", d.NodeID, err)
		}
		for _, r := range routes {
			if r.Bits() < widest(r) {
				return fmt.Errorf("device %q: %s is too much of the internet for a route, mark the device as an exit", d.NodeID, r)
			}
			if isHome(r) {
				// Two devices of one home have the same range. Ranges that only overlap would send part of one home to another.
				for _, other := range carried {
					if other != r && other.Overlaps(r) {
						return fmt.Errorf("devices %q and %q: their home networks %s and %s overlap", carrier[other], d.NodeID, other, r)
					}
				}
				carried, carrier[r] = append(carried, r), d.NodeID
			} else if slices.ContainsFunc(overlay, r.Overlaps) {
				return fmt.Errorf("device %q: the route %s covers addresses of the devices themselves", d.NodeID, r)
			}
		}
	}
	for _, d := range l.Devices {
		own, _ := parsePrefixes(d.Addresses)
		for _, a := range own {
			if slices.ContainsFunc(carried, a.Overlaps) {
				return fmt.Errorf("device %q: its address %s is in the range of a home network", d.NodeID, a)
			}
		}
	}
	return nil
}

// Sign makes the signed list.
func Sign(key *sigbundle.PrivateKey, l *List) ([]byte, error) {
	if err := l.Check(); err != nil {
		return nil, err
	}
	if l.Devices == nil {
		// "No device" is a list too, and the console takes only a list.
		none := *l
		none.Devices = []Device{}
		l = &none
	}
	payload, err := json.Marshal(l)
	if err != nil {
		return nil, err
	}
	bundle, err := key.Sign(Context, payload)
	if err != nil {
		return nil, err
	}
	return json.Marshal(bundle)
}

// Open reads a signed list, if one of the trusted owners signed it.
func Open(data []byte, trusted []sigbundle.Signer) (*List, error) {
	bundle, err := sigbundle.Parse(data)
	if err != nil {
		return nil, err
	}
	payload, _, err := bundle.Verify(Context, trusted)
	if err != nil {
		return nil, err
	}
	var l List
	dec := json.NewDecoder(bytes.NewReader(payload))
	// A field this version does not know may be a restriction it would not enforce.
	dec.DisallowUnknownFields()
	if err := dec.Decode(&l); err != nil {
		return nil, fmt.Errorf("the signed list is not readable: %w", err)
	}
	return &l, l.Check()
}

// LoadTrusted reads the owners' public keys: one signer as neronet-sign prints it, or an array of them.
func LoadTrusted(path string) ([]sigbundle.Signer, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var trusted []sigbundle.Signer
	if json.Unmarshal(data, &trusted) != nil {
		var one sigbundle.Signer
		if err := json.Unmarshal(data, &one); err != nil {
			return nil, fmt.Errorf("%s holds no public key: %w", path, err)
		}
		trusted = []sigbundle.Signer{one}
	}
	if len(trusted) == 0 {
		return nil, fmt.Errorf("%s holds no public key", path)
	}
	for _, s := range trusted {
		if err := s.Check(); err != nil {
			return nil, fmt.Errorf("%s: key %q: %w", path, s.Name, err)
		}
	}
	return trusted, nil
}

// VLESSHash is how a list names the id of a VLESS device, which is a secret.
func VLESSHash(uuid string) string {
	sum := sha256.Sum256([]byte("neronet-vless\x00" + strings.ToLower(strings.TrimSpace(uuid))))
	return hex.EncodeToString(sum[:])
}

// Filter returns the document with everything taken out that the list does not vouch for, and says what that was.
// A nil list vouches for nothing. The document given is not changed.
func (l *List) Filter(doc *control.NetmapResponse) (*control.NetmapResponse, []string) {
	var refused []string
	say := func(format string, args ...any) { refused = append(refused, fmt.Sprintf(format, args...)) }

	devices := map[string]*Device{}
	profiles := map[netip.Prefix]bool{}
	if l != nil {
		for i := range l.Devices {
			d := &l.Devices[i]
			devices[d.NodeID] = d
			if d.Profile {
				own, _ := parsePrefixes(d.Addresses) // Check has parsed them
				for _, a := range own {
					profiles[a] = true
				}
			}
		}
	}

	out := *doc
	out.Peers = nil
	for _, p := range doc.Peers {
		d := devices[p.NodeID]
		switch {
		case d == nil:
			say("%q is not on the list", p.NodeID)
			continue
		case !strings.EqualFold(strings.TrimSpace(p.PublicKeyHex), d.PublicKeyHex):
			say("%q has another key than the one on the list", p.NodeID)
			continue
		case p.Profile != d.Profile:
			say("%q is not the kind of device on the list", p.NodeID)
			continue
		case p.VlessUUID != "" && VLESSHash(p.VlessUUID) != d.VLESSSHA256:
			say("%q has another VLESS id than the one on the list", p.NodeID)
			continue
		}
		p.AllowedIPs = keep(p.AllowedIPs, func(a netip.Prefix) bool { return d.carries(a, profiles) },
			func(raw string) { say("%q may not carry %q", p.NodeID, raw) })
		if len(p.AllowedIPs) == 0 {
			continue
		}
		if p.Exit != nil && p.Exit.Via != "self" && (devices[p.Exit.NodeID] == nil || !devices[p.Exit.NodeID].Exit) {
			say("%q may not leave through %q", p.NodeID, p.Exit.NodeID)
			p.Exit = nil
		}
		out.Peers = append(out.Peers, p)
	}

	out.ExitClients = nil
	for _, c := range doc.ExitClients {
		d := devices[c.NodeID]
		if d == nil {
			say("%q, a client of this exit, is not on the list", c.NodeID)
			continue
		}
		own, _ := parsePrefixes(d.Addresses)
		c.AllowedIPs = keep(c.AllowedIPs, func(a netip.Prefix) bool { return slices.Contains(own, a) },
			func(raw string) { say("%q may not use %q through this exit", c.NodeID, raw) })
		if len(c.AllowedIPs) > 0 {
			out.ExitClients = append(out.ExitClients, c)
		}
	}

	// A home network this node carries (ADR 0061) is for devices of the list, at their own addresses.
	out.Self.LANNetworks = nil
	for _, n := range doc.Self.LANNetworks {
		clients := n.Clients
		n.Clients = nil
		for _, c := range clients {
			d := devices[c.NodeID]
			if d == nil {
				say("%q, a user of this home network, is not on the list", c.NodeID)
				continue
			}
			own, _ := parsePrefixes(d.Addresses)
			c.Addresses = slices.DeleteFunc(slices.Clone(c.Addresses), func(raw string) bool {
				a, err := netip.ParseAddr(raw)
				if err == nil && slices.Contains(own, netip.PrefixFrom(a, a.BitLen())) {
					return false
				}
				say("%q may not use a home network from %q", c.NodeID, raw)
				return true
			})
			n.Clients = append(n.Clients, c)
		}
		out.Self.LANNetworks = append(out.Self.LANNetworks, n)
	}

	// The address of a service is its own (ADR 0065), so it is none of a device of the list or of a network one carries.
	if doc.DNS != nil && len(devices) > 0 {
		var held []netip.Prefix
		for _, d := range devices {
			own, _ := parsePrefixes(d.Addresses)
			routes, _ := parsePrefixes(d.Routes)
			held = append(append(held, own...), routes...)
		}
		dns := *doc.DNS
		dns.Services = slices.DeleteFunc(slices.Clone(dns.Services), func(s control.ServiceName) bool {
			at, err := netip.ParseAddr(s.At)
			if err != nil || !slices.ContainsFunc(held, func(p netip.Prefix) bool { return p.Contains(at.Unmap()) }) {
				return false
			}
			say("%q is said to be at %q, which belongs to a device on the list or to its network", s.Name, s.At)
			return true
		})
		out.DNS = &dns
	}

	// A service answers at a home address only where the owner signed that for its device and port, or the device for the
	// network the address is in (ADR 0067). It keeps its other addresses.
	if out.DNS != nil && slices.ContainsFunc(out.DNS.Services, func(s control.ServiceName) bool { return s.Home != "" }) {
		dns := *out.DNS
		dns.Services = slices.Clone(dns.Services)
		for i, s := range dns.Services {
			if s.Home != "" && !l.homeOf(s) {
				say("%q is said to be at %q, which is not signed for its device", s.Name, s.Home)
				dns.Services[i].Home = ""
			}
		}
		out.DNS = &dns
	}

	// A page on the list, its name and its address in the mesh, leads to the device it was signed for and nowhere else.
	type signedPage struct {
		at      netip.Addr
		devices []netip.Prefix
	}
	pages, byAddress, names := map[string]signedPage{}, map[netip.Addr]bool{}, map[string]string{}
	for _, d := range devices {
		own, _ := parsePrefixes(d.Addresses)
		for _, p := range d.Pages {
			at, _ := netip.ParseAddr(p.At) // Check has parsed it
			pages[p.Name], byAddress[at], names[p.Name] = signedPage{at, own}, true, p.At
		}
	}
	if len(pages) > 0 {
		var dns control.DNSConfig
		if out.DNS != nil {
			dns = *out.DNS
		}
		dns.SignedPages = names
		dns.Services = slices.DeleteFunc(slices.Clone(dns.Services), func(s control.ServiceName) bool {
			at, _ := netip.ParseAddr(s.At)
			page, signed := pages[plainName(s.Name)]
			if !signed && !byAddress[at.Unmap()] {
				return false
			}
			device, err := netip.ParseAddr(s.Address)
			if signed && err == nil && at == page.at && s.AtPort == 443 && s.Page != "" &&
				slices.Contains(page.devices, netip.PrefixFrom(device, device.BitLen())) {
				return false
			}
			say("%q does not lead to the page on the list", s.Name)
			return true
		})
		out.DNS = &dns
	}

	// Services on this node ask whose an address is. The person is the control plane's word; the device is not.
	out.Identities = nil
	for _, id := range doc.Identities {
		d := devices[id.NodeID]
		if d == nil || !strings.EqualFold(strings.TrimSpace(id.PublicKeyHex), d.PublicKeyHex) ||
			(id.Via != "" && (devices[id.Via] == nil || !devices[id.Via].Gateway || !d.Profile)) {
			say("%q is not a device others may be told about", id.NodeID)
			continue
		}
		own, _ := parsePrefixes(d.Addresses)
		if slices.ContainsFunc(id.Addresses, func(raw string) bool {
			a, err := netip.ParseAddr(raw)
			return err != nil || !slices.Contains(own, netip.PrefixFrom(a, a.BitLen()))
		}) {
			say("%q is said to have an address that is not its own", id.NodeID)
			continue
		}
		out.Identities = append(out.Identities, id)
	}
	return &out, refused
}

// Pages returns the pages for the door of the device with this key, those marked that are not on the list as they are here,
// and says which. A nil list has none.
func (l *List) Pages(publicKeyHex string, pages []control.DoorPage) ([]control.DoorPage, []string) {
	var signed []Page
	if l != nil {
		if i := slices.IndexFunc(l.Devices, func(d Device) bool { return strings.EqualFold(d.PublicKeyHex, publicKeyHex) }); i >= 0 {
			signed = l.Devices[i].Pages
		}
	}
	var refused []string
	out := slices.Clone(pages)
	for i := range out {
		p := &out[i]
		p.Unsigned = !slices.ContainsFunc(signed, func(s Page) bool {
			return s.Name == plainName(p.Name) && s.Scheme == p.Scheme && s.Address == p.Address && s.OtherOrigins == p.OtherOrigins &&
				slices.Equal(s.Keys, p.Keys)
		})
		if p.Unsigned {
			refused = append(refused, fmt.Sprintf("the page %q is not on the list as it is here", p.Name))
		}
	}
	return out, refused
}

// homeOf is whether a service may answer at its home address. One that is signed by itself belongs to its device, whoever
// carries the network around it.
func (l *List) homeOf(s control.ServiceName) bool {
	at, err := netip.ParseAddr(s.Address)
	to, homeErr := netip.ParseAddrPort(s.Home)
	if l == nil || err != nil || homeErr != nil || !to.Addr().Is4() {
		return false
	}
	covered := false
	for _, d := range l.Devices {
		own, _ := parsePrefixes(d.Addresses)
		is := slices.Contains(own, netip.PrefixFrom(at, at.BitLen()))
		if i := slices.IndexFunc(d.Homes, func(h Home) bool { return h.At == to.String() }); i >= 0 {
			return is && d.Homes[i].Port == s.Port
		}
		routes, _ := parsePrefixes(d.Routes)
		covered = covered || is && slices.ContainsFunc(routes, func(p netip.Prefix) bool { return p.Contains(to.Addr()) })
	}
	return covered
}

// Shares returns the things of its home network that the device with this key opens, without those behind a port that the
// owner signed for another thing, and says which.
func (l *List) Shares(publicKeyHex string, shares []control.LANShare) ([]control.LANShare, []string) {
	var signed []Home
	if l != nil {
		if i := slices.IndexFunc(l.Devices, func(d Device) bool { return strings.EqualFold(d.PublicKeyHex, publicKeyHex) }); i >= 0 {
			signed = l.Devices[i].Homes
		}
	}
	var refused []string
	out := slices.DeleteFunc(slices.Clone(shares), func(s control.LANShare) bool {
		to, port := fmt.Sprintf("%s:%d", s.Host, s.HostPort), func(h Home) bool { return h.Port == s.Port }
		if !slices.ContainsFunc(signed, port) || slices.Contains(signed, Home{At: to, Port: s.Port}) {
			return false
		}
		refused = append(refused, fmt.Sprintf("port %d is signed for another thing than %q", s.Port, to))
		return true
	})
	return out, refused
}

// carries is whether traffic for a may go to d: its own addresses, a subnet on the list (or a part of one), the
// internet if it is an exit, and the addresses of profile devices if it is a gateway.
func (d *Device) carries(a netip.Prefix, profiles map[netip.Prefix]bool) bool {
	own, _ := parsePrefixes(d.Addresses)
	if slices.Contains(own, a) || (d.Gateway && profiles[a]) || (d.Exit && slices.Contains(defaults, a)) {
		return true
	}
	routes, _ := parsePrefixes(d.Routes)
	return slices.ContainsFunc(routes, func(r netip.Prefix) bool { return r.Bits() <= a.Bits() && r.Contains(a.Addr()) })
}

// keep never writes to the list it was given: it belongs to the document that arrived.
func keep(in []string, ok func(netip.Prefix) bool, refused func(string)) []string {
	var out []string
	for _, raw := range in {
		if p, err := netip.ParsePrefix(strings.TrimSpace(raw)); err == nil && ok(p.Masked()) {
			out = append(out, raw)
		} else {
			refused(raw)
		}
	}
	return out
}
