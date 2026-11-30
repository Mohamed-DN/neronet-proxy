// Package killswitch keeps traffic from leaving a computer outside its tunnel: an nftables ruleset on Linux
// (this file), Windows Filtering Platform filters on Windows (wfp_windows.go), pf rules in an
// anchor on macOS (pf.go). It is the plan
// cmd/neronet-linux used on its own, made into a package so the app uses the same one.
//
// The ruleset filters output only: everything is dropped except loopback, the tunnel interface, and the
// exceptions the Plan lists. Input is not filtered; replies come in on the physical link.
package killswitch

import (
	"fmt"
	"net/netip"
	"os/exec"
	"strings"
)

// Plan says what may still leave the machine.
type Plan struct {
	// Table is the nft table, in the inet family (IPv4 and IPv6).
	Table string
	// Iface is the tunnel interface; everything routed into it is accepted.
	Iface string
	// Mark, when set, exempts every packet that carries this packet mark: the service that carries the
	// tunnel (its transport to the peers, the control plane, the relays) marks its own sockets (see
	// pkg/sockmark), so it is not itself a leak while everything else, other root processes included, is.
	Mark *uint32
	// DHCP lets address requests out (IPv4 and DHCPv6 client to server), so a lease can be renewed.
	DHCP bool
	// AllowLAN lets traffic to the private ranges out: RFC 1918, link-local, ULA.
	AllowLAN bool
	// UDP and TCP are endpoints that may be reached outside the tunnel (a peer's transport port, the
	// control plane).
	UDP, TCP []netip.AddrPort
	// AppPath is the service's own executable. Windows only: its traffic is exempt, matched by the
	// application id the kernel derives from this path (the counterpart of Mark, which Windows has not).
	AppPath string
	// Group is the group the service runs under. macOS only: pf matches the service's TCP and UDP sockets
	// by it (the counterpart of Mark, which macOS has not).
	Group string
}

// ValidName reports whether name is usable as an interface or table name in an nft rule: letters, digits,
// hyphen and underscore only, at most 15 characters for an interface.
func ValidName(name string, max int) bool {
	if name == "" || len(name) > max {
		return false
	}
	for _, c := range name {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-' || c == '_') {
			return false
		}
	}
	return true
}

// Ruleset returns the nft script for p.
func Ruleset(p Plan) (string, error) {
	if !ValidName(p.Iface, 15) {
		return "", fmt.Errorf("interface name %q cannot be used in a firewall rule", p.Iface)
	}
	if !ValidName(p.Table, 64) {
		return "", fmt.Errorf("table name %q cannot be used in a firewall rule", p.Table)
	}
	var b strings.Builder
	fmt.Fprintf(&b, "table inet %s {\n", p.Table)
	b.WriteString("\tchain output {\n")
	b.WriteString("\t\ttype filter hook output priority filter; policy drop;\n")
	b.WriteString("\t\toifname \"lo\" accept\n")
	fmt.Fprintf(&b, "\t\toifname \"%s\" accept\n", p.Iface)
	if p.Mark != nil {
		fmt.Fprintf(&b, "\t\tmeta mark 0x%x accept\n", *p.Mark)
	}
	if p.DHCP {
		b.WriteString("\t\tudp sport 68 udp dport 67 accept\n")
		b.WriteString("\t\tudp sport 546 udp dport 547 accept\n")
	}
	if p.AllowLAN {
		b.WriteString("\t\tip daddr { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16 } accept\n")
		b.WriteString("\t\tip6 daddr { fc00::/7, fe80::/10 } accept\n")
	}
	for _, e := range []struct {
		proto string
		eps   []netip.AddrPort
	}{{"udp", p.UDP}, {"tcp", p.TCP}} {
		for _, ep := range e.eps {
			family := "ip"
			if ep.Addr().Is6() {
				family = "ip6"
			}
			fmt.Fprintf(&b, "\t\t%s daddr %s %s dport %d accept\n", family, ep.Addr(), e.proto, ep.Port())
		}
	}
	// What is not accepted is refused at once, not silently dropped: a connection that was open before the
	// switch was armed gets a reset instead of hanging, and a program learns that it has no way out.
	b.WriteString("\t\tmeta l4proto tcp reject with tcp reset\n")
	b.WriteString("\t\treject with icmpx type admin-prohibited\n")
	b.WriteString("\t}\n}\n")
	return b.String(), nil
}

// Switch loads and removes the table. Run is how a command is executed (exec in production, a fake in
// tests); nil means exec.
type Switch struct {
	Run func(stdin, name string, args ...string) error
}

func (s *Switch) run(stdin, name string, args ...string) error {
	if s.Run != nil {
		return s.Run(stdin, name, args...)
	}
	cmd := exec.Command(name, args...)
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return nil
}

// Armed reports whether table exists.
func (s *Switch) Armed(table string) bool {
	return s.run("", "nft", "list", "table", "inet", table) == nil
}

// Arm installs the table, replacing one left by an earlier run: a ruleset is never stacked on another.
func (s *Switch) Arm(p Plan) error {
	script, err := Ruleset(p)
	if err != nil {
		return err
	}
	// One nft transaction: make sure the table exists, delete it, load the new one. nft applies a file all or
	// nothing, so there is no instant without a table. (Deleting first in a command of its own left one: a packet
	// that arrived between the two commands was not filtered.)
	script = "add table inet " + p.Table + "\ndelete table inet " + p.Table + "\n" + script
	if err := s.run(script, "nft", "-f", "-"); err != nil {
		return fmt.Errorf("loading the kill switch with nft: %w", err)
	}
	return nil
}

// Disarm removes the table; one that is not there is not an error.
func (s *Switch) Disarm(table string) error {
	if !s.Armed(table) {
		return nil
	}
	return s.run("", "nft", "delete", "table", "inet", table)
}
