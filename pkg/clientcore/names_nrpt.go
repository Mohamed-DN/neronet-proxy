package clientcore

import (
	"errors"
	"fmt"
	"net"
	"regexp"
	"strings"
	"time"
)

// Mesh names on Windows (ADR 0040 addendum). The service answers them itself on 100.100.100.100, an
// address it gives the Wintun adapter, and points the system at it with a Name Resolution Policy Table rule
// for the mesh domains only: every other name keeps going to the resolvers of the network. The rule is the
// service's own (it carries a comment that names it), is removed when the tunnel goes down and again at the
// next start of the service if it was killed, and is a catch-all only while a full-tunnel exit is on.
//
// The commands are those of the host (netsh, and the DnsClient cmdlets of PowerShell); the code that builds
// them has no Windows-only dependency, so the Linux tests show exactly what would be run.

// nrptComment marks the rules that are ours; only those are ever removed.
const nrptComment = "NeroNet mesh names"

var domainPattern = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?){0,3}$`)

func (o *osNames) powershell(script string) error {
	return o.run("", "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "$ErrorActionPreference='Stop'; "+script)
}

// removeRuleScript deletes the rules this service made, found by their comment, and nothing else.
const removeRuleScript = "Get-DnsClientNrptRule | Where-Object { $_.Comment -eq '" + nrptComment + "' } | ForEach-Object { Remove-DnsClientNrptRule -Name $_.Name -Force }"

func (o *osNames) applyWindows(server string, domains []string) NamesState {
	const method = "nrpt"
	if len(domains) == 0 {
		domains = defaultDomains
	}
	spaces := make([]string, 0, len(domains))
	for _, d := range domains {
		d = strings.ToLower(strings.Trim(d, "."))
		// The domains come from the console and go into a script: only plain labels are let through.
		if !domainPattern.MatchString(d) {
			return NamesState{Status: NamesNotSetUp, Method: method, Reason: fmt.Sprintf("the mesh domain %q is not a plain domain name; the system resolver was not changed", d)}
		}
		spaces = append(spaces, "'."+d+"'")
	}
	if net.ParseIP(server) == nil || strings.ContainsAny(server, "' \t") {
		return NamesState{Status: NamesNotSetUp, Method: method, Reason: "the resolver address is not an IP address"}
	}
	// An entry left by a service that was killed is replaced, not stacked.
	script := removeRuleScript + "; Add-DnsClientNrptRule -Namespace " + strings.Join(spaces, ",") +
		" -NameServers '" + server + "' -Comment '" + nrptComment + "'; Clear-DnsClientCache"
	if err := o.powershell(script); err != nil {
		return NamesState{Status: NamesNotSetUp, Method: method, Reason: err.Error()}
	}
	return NamesState{Status: NamesOK, Method: method}
}

// applyFullWindows points every name at the exit's resolver with one more NRPT rule, for the namespace "." (all
// names), carrying the same comment as the mesh rule so that the same cleanup, at the end of the tunnel, at the
// next start of the service and in the uninstaller, removes it. NRPT, not the DNS servers of the adapters: it is
// one rule of ours instead of a change to every adapter the person has, it takes precedence over the servers of
// every adapter (so no name goes to the network's resolver, whichever adapter is first), and removing it
// restores the previous state exactly because nothing else was written.
func (o *osNames) applyFullWindows(server string) NamesState {
	const method = "nrpt"
	if net.ParseIP(server) == nil || strings.ContainsAny(server, "' \t") {
		return NamesState{Status: NamesNotSetUp, Method: method, Reason: "the resolver address is not an IP address"}
	}
	script := removeRuleScript + "; Add-DnsClientNrptRule -Namespace '.' -NameServers '" + server + "' -Comment '" + nrptComment + "'; Clear-DnsClientCache"
	if err := o.powershell(script); err != nil {
		return NamesState{Status: NamesNotSetUp, Method: method, Reason: err.Error()}
	}
	return NamesState{Status: NamesOK, Method: method}
}

// RemoveMeshNameRules removes the NRPT rules this app made (by their comment) and nothing else. The
// uninstaller calls it, so a service that was killed leaves no rule behind. Not Windows: nothing to do.
func RemoveMeshNameRules() error {
	o := newOSNames()
	if !o.windows {
		return nil
	}
	return o.removeWindows()
}

func (o *osNames) removeWindows() error {
	return o.powershell(removeRuleScript + "; Clear-DnsClientCache")
}

// addResolverAddr gives the tunnel interface the mesh resolver address so that the service can listen on
// it. On Windows it is added without becoming a source address, so the person's own packets keep leaving
// from the mesh address of the device.
func (o *osNames) addResolverAddr(link string) error {
	if !validLink(link) {
		return errors.New("the tunnel interface has an unexpected name")
	}
	if o.windows {
		err := o.run("", "netsh", "interface", "ipv4", "add", "address", "name="+link, "address="+MeshResolverAddr, "mask=255.255.255.255", "skipassource=true", "store=active")
		if err != nil && !strings.Contains(strings.ToLower(err.Error()), "already exists") {
			return err
		}
		return nil
	}
	if o.darwin {
		return o.addLoopbackAlias()
	}
	if err := o.run("", "ip", "addr", "add", MeshResolverAddr+"/32", "dev", link); err != nil && !strings.Contains(err.Error(), "File exists") {
		return err
	}
	return nil
}

func (o *osNames) delResolverAddr(link string) error {
	if o.windows {
		return o.run("", "netsh", "interface", "ipv4", "delete", "address", "name="+link, "address="+MeshResolverAddr)
	}
	if o.darwin {
		return o.delLoopbackAlias()
	}
	return o.run("", "ip", "addr", "del", MeshResolverAddr+"/32", "dev", link)
}

var linkPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,15}$`)

func validLink(l string) bool { return linkPattern.MatchString(l) }

// listenResolver opens the resolver socket. On Windows a new address is usable only after the duplicate
// address check, a moment later than the call that added it, so the bind is tried again for a few seconds.
func (n *NameService) listenResolver() (net.PacketConn, error) {
	addr := net.JoinHostPort(MeshResolverAddr, "53")
	if !n.os.windows {
		return n.listen(addr)
	}
	var err error
	for i := 0; i < 50; i++ {
		var c net.PacketConn
		if c, err = n.listen(addr); err == nil {
			return c, nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	return nil, err
}
