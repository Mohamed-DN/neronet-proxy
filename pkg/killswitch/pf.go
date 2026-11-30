package killswitch

import (
	"fmt"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
)

// The macOS kill switch: pf, the packet filter of the BSDs, with the rules in an anchor of their own.
//
// What it does, in the same terms as the nftables ruleset: output only, everything is refused except
// loopback, the tunnel's utun, the service's own sockets, DHCP, the local network when the person allows it
// and the endpoints the plan lists. Input is not filtered: replies come in on the physical link.
//
// How the service's traffic is told from everybody else's. pf has no packet mark; it can match a TCP or UDP
// packet by the user or the group that owns the socket. The user would be root, which also runs every other
// privileged process of the machine, so a process that is not the service but runs as root would pass. The
// group is better: the launchd job runs as root with a group of its own (Plan.Group, created by
// `neronet-appd install`), and only sockets the service opens carry it. A root process can still change its
// own group, as a root process on Linux can set the mark; the filter guards against programs that are not
// trying to get around it, not against root. The match works for TCP and UDP only, which is all the service
// uses (its transport, the control plane, its name lookups).
//
// Where the rules live. pf evaluates the anchors the main ruleset refers to. The stock /etc/pf.conf of
// macOS has `anchor "com.apple/*"`, so an anchor below com.apple is evaluated without touching the main
// ruleset; ours is com.apple/100.<table>, ahead of the 200-series anchors of the system. A main ruleset
// without that line (a customised pf.conf) would make the anchor inert: Arm checks for it and refuses
// instead of reporting a switch that does nothing.
//
// How pf is switched on and put back. `pfctl -E` takes a reference and prints a token; `pfctl -X token`
// gives it back, and pf is disabled only when the last reference goes. The token is kept in a file, so a
// service that was killed releases it at its next start. Nothing else of pf's state is read or written:
// the main ruleset, other anchors and other tokens are left as they are.

// ServiceGroup is the group the macOS service runs under, and the pf rule's match.
const ServiceGroup = "_neronetapp"

// PFAnchorPrefix is where our anchors live inside the main ruleset's com.apple/* wildcard.
const PFAnchorPrefix = "com.apple/100."

const pfctlBin = "/sbin/pfctl"

var (
	groupPattern   = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_-]{0,31}$`)
	pfTokenPattern = regexp.MustCompile(`Token\s*:\s*(\d+)`)
	digitsPattern  = regexp.MustCompile(`^\d+$`)
	wildcardAnchor = regexp.MustCompile(`anchor "com\.apple/\*"`)
)

// PFRuleset returns the pf rules of the anchor for p.
func PFRuleset(p Plan) (string, error) {
	if !ValidName(p.Iface, 15) {
		return "", fmt.Errorf("interface name %q cannot be used in a firewall rule", p.Iface)
	}
	if !ValidName(p.Table, 64) {
		return "", fmt.Errorf("table name %q cannot be used in a firewall rule", p.Table)
	}
	if !groupPattern.MatchString(p.Group) {
		return "", fmt.Errorf("group %q cannot be used in a firewall rule: pf tells the service's traffic by its group", p.Group)
	}
	var b strings.Builder
	b.WriteString("pass out quick on lo0 all no state\n")
	fmt.Fprintf(&b, "pass out quick on %s all no state\n", p.Iface)
	fmt.Fprintf(&b, "pass out quick proto { tcp, udp } from any to any group %s no state\n", p.Group)
	if p.DHCP {
		b.WriteString("pass out quick inet proto udp from any port 68 to any port 67 no state\n")
		b.WriteString("pass out quick inet6 proto udp from any port 546 to any port 547 no state\n")
	}
	if p.AllowLAN {
		b.WriteString("pass out quick inet from any to { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16 } no state\n")
		b.WriteString("pass out quick inet6 from any to { fc00::/7, fe80::/10 } no state\n")
	}
	for _, e := range []struct {
		proto string
		eps   []netip.AddrPort
	}{{"udp", p.UDP}, {"tcp", p.TCP}} {
		for _, ep := range e.eps {
			family := "inet"
			if ep.Addr().Is6() {
				family = "inet6"
			}
			fmt.Fprintf(&b, "pass out quick %s proto %s from any to %s port %d no state\n", family, e.proto, ep.Addr(), ep.Port())
		}
	}
	// Every pass rule is stateless ("no state"). A rule that creates state matches only the first packet of a TCP
	// connection (flags S/SA), so a connection that was open before the switch was armed (the console's database
	// connection on loopback, the service's own control connection) would fall through to the block below and be
	// reset: found on a runner, where lockdown broke the loopback traffic of a program that was not meant to be
	// touched. Input is not filtered, so replies need no state.
	// Refused at once, as on Linux: a TCP connection gets a reset and a UDP socket an ICMP error, so a
	// program learns that it has no way out instead of hanging.
	b.WriteString("block return out quick all\n")
	return b.String(), nil
}

// PF loads and removes the anchor. Run is how a command is executed and returns what it printed (exec in
// production, a fake in tests); nil means exec.
type PF struct {
	Run func(stdin, name string, args ...string) (string, error)
	// TokenFile holds the reference `pfctl -E` returned, until it is given back.
	TokenFile string
}

func (s *PF) run(stdin, name string, args ...string) (string, error) {
	if s.Run != nil {
		return s.Run(stdin, name, args...)
	}
	cmd := exec.Command(name, args...)
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		return string(out), fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return string(out), nil
}

func anchorOf(table string) string { return PFAnchorPrefix + table }

func (s *PF) token() string {
	b, err := os.ReadFile(s.TokenFile)
	if err != nil {
		return ""
	}
	t := strings.TrimSpace(string(b))
	if !digitsPattern.MatchString(t) {
		return ""
	}
	return t
}

// mainEvaluatesAnchors is nil when the main ruleset reaches com.apple/* anchors at all.
func (s *PF) mainEvaluatesAnchors() error {
	out, err := s.run("", pfctlBin, "-sr")
	if err != nil {
		return fmt.Errorf("reading the pf main ruleset: %w", err)
	}
	if !wildcardAnchor.MatchString(out) {
		return fmt.Errorf("the main pf ruleset (/etc/pf.conf) does not evaluate com.apple/* anchors, so an anchor of ours would do nothing; it is not changed")
	}
	return nil
}

// Armed reports whether our rules are loaded and pf is switched on.
func (s *PF) Armed(table string) bool {
	rules, err := s.run("", pfctlBin, "-a", anchorOf(table), "-sr")
	if err != nil || !strings.Contains(rules, "block return out quick") {
		return false
	}
	info, err := s.run("", pfctlBin, "-si")
	return err == nil && strings.Contains(info, "Status: Enabled")
}

// Arm loads the rules into the anchor (one atomic replacement, never stacked) and takes a reference on pf.
func (s *PF) Arm(p Plan) error {
	script, err := PFRuleset(p)
	if err != nil {
		return err
	}
	if err := s.mainEvaluatesAnchors(); err != nil {
		return err
	}
	if _, err := s.run(script, pfctlBin, "-a", anchorOf(p.Table), "-f", "-"); err != nil {
		return fmt.Errorf("loading the kill switch with pfctl: %w", err)
	}
	if s.token() != "" {
		return nil
	}
	out, err := s.run("", pfctlBin, "-E")
	m := pfTokenPattern.FindStringSubmatch(out)
	if err != nil || m == nil {
		_, _ = s.run("", pfctlBin, "-a", anchorOf(p.Table), "-F", "all")
		if err == nil {
			err = fmt.Errorf("pfctl -E gave no token: %s", strings.TrimSpace(out))
		}
		return fmt.Errorf("switching pf on: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(s.TokenFile), 0o700); err == nil {
		err = os.WriteFile(s.TokenFile, []byte(m[1]+"\n"), 0o600)
		if err != nil {
			_, _ = s.run("", pfctlBin, "-X", m[1])
			_, _ = s.run("", pfctlBin, "-a", anchorOf(p.Table), "-F", "all")
			return fmt.Errorf("keeping the pf token: %w", err)
		}
	} else {
		_, _ = s.run("", pfctlBin, "-X", m[1])
		_, _ = s.run("", pfctlBin, "-a", anchorOf(p.Table), "-F", "all")
		return err
	}
	return nil
}

// Disarm empties the anchor and gives back the reference, so pf is as it was before Arm; one that is not
// armed is not an error.
func (s *PF) Disarm(table string) error {
	_, flushErr := s.run("", pfctlBin, "-a", anchorOf(table), "-F", "all")
	if t := s.token(); t != "" {
		// A token that pf no longer knows (after a reboot) is refused; the file goes either way.
		_, _ = s.run("", pfctlBin, "-X", t)
		if err := os.Remove(s.TokenFile); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	if flushErr != nil && s.Armed(table) {
		return fmt.Errorf("removing the kill switch with pfctl: %w", flushErr)
	}
	return nil
}
