// Package door is the https door of a network (ADR 0064): it ends TLS for the web pages of the mesh under names of their
// own and passes each request to the program that has the page.
//
// It runs as a process of its own, because it reads what strangers send and holds the certificate's key. The node decides
// who may come in, by the policy that judges packets, and hands over each connection on a unix socket with one header that
// says for which service and from which device. The door has no way to the mesh, no key of it, and no port of its own.
package door

import (
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"errors"
	"fmt"
	"net/netip"
	"regexp"
	"slices"
	"strings"
)

// Service is a page and where it really is.
type Service struct {
	ID string `json:"id"`
	// Name is the whole name people open, in lower case and without a final dot.
	Name   string `json:"name"`
	Target Target `json:"target"`
	// OtherOrigins lets pages of other names send changes to this one. A few programs need it.
	OtherOrigins bool `json:"other_origins,omitempty"`
}

// Target is where the program answers. It comes from the service and never from a request.
type Target struct {
	Scheme  string         `json:"scheme"` // http or https
	Address netip.AddrPort `json:"address"`
	// Keys are the public keys the program may show over https (KeyOf), usually one. Nothing else is accepted, whoever
	// signed the certificate, so one that a program made for itself is as good as any. With none the page stays closed,
	// and the door says which key the program shows (State).
	Keys []string `json:"keys,omitempty"`
}

// KeyOf names the public key of a certificate. A renewal that keeps the key keeps the name.
func KeyOf(c *x509.Certificate) string {
	sum := sha256.Sum256(c.RawSubjectPublicKeyInfo)
	return hex.EncodeToString(sum[:])
}

// IsKey is whether a text has the form of KeyOf.
func IsKey(k string) bool { return keyShape.MatchString(k) }

var (
	nameShape = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$`)
	keyShape  = regexp.MustCompile(`^[0-9a-f]{64}$`)

	// never are addresses that no page of the network has: the mesh itself, where the policy of the node would be passed
	// by, link-local ones, where clouds keep the credentials of a machine, and what is not one program on one machine.
	never = []netip.Prefix{
		netip.MustParsePrefix("100.64.0.0/10"), netip.MustParsePrefix("fd7a:115c:a1e0::/48"),
		netip.MustParsePrefix("169.254.0.0/16"), netip.MustParsePrefix("fe80::/10"), netip.MustParsePrefix("fd00:ec2::/32"),
		netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("224.0.0.0/3"), netip.MustParsePrefix("ff00::/8"),
		netip.MustParsePrefix("::/128"),
	}
	// neverPorts give files by who asks, and behind a door everybody asks from the same address.
	neverPorts = []uint16{111, 139, 445, 2049}
)

// Check is whether the door may serve this. closed are the programs beside the door that a page must not lead to, such as
// the node and the control server; one with port 0 stands for the whole address.
func (s *Service) Check(closed []netip.AddrPort) error {
	if s.ID == "" || !nameShape.MatchString(s.Name) || len(s.Name) > 253 {
		return fmt.Errorf("service %q has no id or no usable name", s.ID)
	}
	at := netip.AddrPortFrom(s.Target.Address.Addr().Unmap(), s.Target.Address.Port())
	switch {
	case !at.IsValid() || at.Port() == 0 || at.Addr().Zone() != "":
		return fmt.Errorf("service %s: no address to pass its requests to", s.Name)
	case slices.ContainsFunc(never, func(p netip.Prefix) bool { return p.Contains(at.Addr()) }):
		return fmt.Errorf("service %s: %s is not an address for a page", s.Name, at.Addr())
	case at.Addr() == netip.IPv6Loopback():
		return fmt.Errorf("service %s: a program on this machine is reached at 127.0.0.1, where it can tell the door from the machine", s.Name)
	case slices.Contains(neverPorts, at.Port()):
		return fmt.Errorf("service %s: port %d gives files by who asks, and would take everybody for the door", s.Name, at.Port())
	case slices.ContainsFunc(closed, func(c netip.AddrPort) bool {
		same := c.Addr().Unmap() == at.Addr() || c.Addr().IsLoopback() && at.Addr().IsLoopback()
		return same && (c.Port() == 0 || c.Port() == at.Port())
	}):
		return fmt.Errorf("service %s: %s belongs to NeroNet itself", s.Name, at)
	}
	switch s.Target.Scheme {
	case "http":
		if !at.Addr().IsLoopback() && !at.Addr().IsPrivate() {
			return fmt.Errorf("service %s: http goes only to this machine or its own network, nobody protects it further away", s.Name)
		}
		if len(s.Target.Keys) > 0 {
			return fmt.Errorf("service %s: http has no key to compare", s.Name)
		}
	case "https":
		if len(s.Target.Keys) > 2 {
			return fmt.Errorf("service %s: https takes the key its program shows, and at most the next one", s.Name)
		}
		if slices.ContainsFunc(s.Target.Keys, func(k string) bool { return !IsKey(k) }) {
			return fmt.Errorf("service %s: a key is 64 hexadecimal digits", s.Name)
		}
	default:
		return fmt.Errorf("service %s: %q is neither http nor https", s.Name, s.Target.Scheme)
	}
	return nil
}

// Visit is what the node says of a connection it hands over.
type Visit struct {
	Service string `json:"service"`
	// Device is the id of the device, From its address in the mesh.
	Device string     `json:"device"`
	From   netip.Addr `json:"from"`
	// Entrance is a visitor from the internet: From is the address of the entrance that passes them on, and Device is empty,
	// so that a door from before links refuses them. Without a link they get nothing (link.go).
	Entrance bool `json:"entrance,omitempty"`
	// Plain is a visitor at port 80, who is sent to https and gets nothing else.
	Plain bool `json:"plain,omitempty"`
	// States asks how the pages are doing, for nobody in particular. The door answers with a list of State.
	States bool `json:"states,omitempty"`
	// Request asks for what the door wants its next certificate with. The door answers with a Request, or null.
	Request bool `json:"request,omitempty"`
	// Uses asks when the links were last used. The door answers with a list of LinkUse.
	Uses bool `json:"uses,omitempty"`
}

func (v *Visit) check() error {
	if v.Service == "" || (v.Device == "") != v.Entrance || v.Entrance && v.Plain || !v.From.IsValid() || strings.ContainsAny(v.Device+v.Service, "\r\n") {
		return errors.New("the node did not say who comes for what")
	}
	return nil
}
