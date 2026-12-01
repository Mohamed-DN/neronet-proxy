package clientcore

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
)

// Mesh names on macOS (ADR 0040 addendum). The service answers them itself on 100.100.100.100, an alias it
// gives the loopback interface, and points the system at it with one file per mesh domain in /etc/resolver:
// the resolver of macOS reads those files and sends a name under that domain, and only that, to the
// nameserver in the file. Every other name keeps going to the resolvers of the network.
//
// The files are the service's own: the first line is a marker that names it, only a file with the marker is
// ever overwritten or removed, and a file of the same name without it is somebody else's and is left alone
// (the names are then reported as not set up, with the reason). They are removed when the tunnel goes down
// and again at the next start of the service if it was killed. The code has no macOS-only dependency, so the
// Linux tests show exactly what is written.

const (
	ifconfigBin = "/sbin/ifconfig"
	// resolverMarker is the first line of every file of ours.
	resolverMarker = "# neronet-app mesh names: made by neronet-appd, removed when it stops"
)

// The resolver address is an alias of the loopback interface, not of the utun. On a point-to-point utun the
// address got a host route into the utun itself (netstat showed "100.100.100.100 ... UH utun233"), so a query to
// it was handed to the tunnel and never reached the service's socket (found on a runner: dig timed out). An alias
// of lo0 is delivered locally; the mesh route into the utun is the less specific one.
func (o *osNames) addLoopbackAlias() error {
	return o.run("", ifconfigBin, "lo0", "inet", MeshResolverAddr, "netmask", "255.255.255.255", "alias")
}

func (o *osNames) delLoopbackAlias() error {
	return o.run("", ifconfigBin, "lo0", "inet", MeshResolverAddr, "-alias")
}

func (o *osNames) resolverPath() string {
	if o.resolverDir != "" {
		return o.resolverDir
	}
	return "/etc/resolver"
}

func isOurResolverFile(path string) bool {
	b, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	first, _, _ := strings.Cut(string(b), "\n")
	return strings.TrimSpace(first) == resolverMarker
}

func (o *osNames) applyDarwin(server string, domains []string) NamesState {
	const method = "resolver-files"
	if len(domains) == 0 {
		domains = defaultDomains
	}
	var names []string
	for _, d := range domains {
		d = strings.ToLower(strings.Trim(d, "."))
		// The domain becomes a file name: only plain labels are let through.
		if !domainPattern.MatchString(d) {
			return NamesState{Status: NamesNotSetUp, Method: method, Reason: fmt.Sprintf("the mesh domain %q is not a plain domain name; the system resolver was not changed", d)}
		}
		names = append(names, d)
	}
	if net.ParseIP(server) == nil {
		return NamesState{Status: NamesNotSetUp, Method: method, Reason: "the resolver address is not an IP address"}
	}
	dir := o.resolverPath()
	// Files of an earlier run that the netmap no longer lists are removed, then the current ones written.
	_ = o.removeDarwin()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return NamesState{Status: NamesNotSetUp, Method: method, Reason: err.Error()}
	}
	var written []string
	for _, d := range names {
		path := filepath.Join(dir, d)
		if _, err := os.Lstat(path); err == nil && !isOurResolverFile(path) {
			for _, w := range written {
				_ = os.Remove(w)
			}
			return NamesState{Status: NamesNotSetUp, Method: method, Reason: fmt.Sprintf("%s exists and is not ours; it is not replaced", path)}
		}
		if err := os.WriteFile(path, []byte(resolverMarker+"\nnameserver "+server+"\n"), 0o644); err != nil {
			for _, w := range written {
				_ = os.Remove(w)
			}
			return NamesState{Status: NamesNotSetUp, Method: method, Reason: err.Error()}
		}
		written = append(written, path)
	}
	return NamesState{Status: NamesOK, Method: method}
}

// removeDarwin deletes the files that carry our marker, and nothing else.
func (o *osNames) removeDarwin() error {
	dir := o.resolverPath()
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	var first error
	for _, e := range entries {
		path := filepath.Join(dir, e.Name())
		if e.Type().IsRegular() && isOurResolverFile(path) {
			if err := os.Remove(path); err != nil && first == nil {
				first = err
			}
		}
	}
	// The directory does not exist on a stock macOS; one that is empty now is taken away with our files.
	_ = os.Remove(dir)
	return first
}

// darwinDNSRestoreFile keeps what the DNS servers of every network service were before a full-tunnel exit pointed
// them at the exit's resolver, so that taking the exit away (or the next start of a service that was killed)
// puts back exactly that.
const darwinDNSRestoreFile = "/Library/Application Support/NeroNet/app/dns-restore.json"

func (o *osNames) dnsRestorePath() string {
	if o.dnsRestore != "" {
		return o.dnsRestore
	}
	return darwinDNSRestoreFile
}

const networksetupBin = "/usr/sbin/networksetup"

// networkServices lists the enabled network services (Wi-Fi, Ethernet, ...). A service marked disabled has an
// asterisk in front of its name and is left alone.
func (o *osNames) networkServices() ([]string, error) {
	out, err := o.output(networksetupBin, "-listallnetworkservices")
	if err != nil {
		return nil, fmt.Errorf("networksetup -listallnetworkservices: %w: %s", err, strings.TrimSpace(out))
	}
	var svcs []string
	for i, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "*") || (i == 0 && strings.HasPrefix(line, "An asterisk")) {
			continue
		}
		svcs = append(svcs, line)
	}
	return svcs, nil
}

// currentDNS returns the DNS servers set by hand on a service, empty when it has none set (it then uses what its
// DHCP lease says, which is what "Empty" gives back).
func (o *osNames) currentDNS(svc string) ([]string, error) {
	out, err := o.output(networksetupBin, "-getdnsservers", svc)
	if err != nil {
		return nil, fmt.Errorf("networksetup -getdnsservers %q: %w: %s", svc, err, strings.TrimSpace(out))
	}
	var servers []string
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if net.ParseIP(line) != nil {
			servers = append(servers, line)
		}
	}
	return servers, nil
}

// applyFullDarwin points every network service at the exit's resolver. The resolver files of the mesh domains
// stay out of the way: a catch-all through the exit answers mesh names as well. The settings of a service are the
// only thing macOS offers that makes every name, whatever the interface, go to one server and that is undone by
// writing the old value back; the person's own DNS servers, if any, are remembered in a file and written back.
func (o *osNames) applyFullDarwin(server string) NamesState {
	const method = "networksetup"
	if net.ParseIP(server) == nil {
		return NamesState{Status: NamesNotSetUp, Method: method, Reason: "the resolver address is not an IP address"}
	}
	// A restore file of an earlier run (a service that was killed) is honoured first: what was there before us is
	// in it, and reading the services now would take our own setting for theirs.
	_ = o.restoreDarwinDNS()
	svcs, err := o.networkServices()
	if err != nil {
		return NamesState{Status: NamesNotSetUp, Method: method, Reason: err.Error()}
	}
	if len(svcs) == 0 {
		return NamesState{Status: NamesNotSetUp, Method: method, Reason: "no network service was found to point at the exit's resolver"}
	}
	saved := map[string][]string{}
	for _, s := range svcs {
		cur, err := o.currentDNS(s)
		if err != nil {
			return NamesState{Status: NamesNotSetUp, Method: method, Reason: err.Error()}
		}
		saved[s] = cur
	}
	b, _ := json.Marshal(saved)
	if err := os.MkdirAll(filepath.Dir(o.dnsRestorePath()), 0o700); err != nil {
		return NamesState{Status: NamesNotSetUp, Method: method, Reason: err.Error()}
	}
	if err := os.WriteFile(o.dnsRestorePath(), b, 0o600); err != nil {
		return NamesState{Status: NamesNotSetUp, Method: method, Reason: err.Error()}
	}
	for _, s := range svcs {
		if err := o.run("", networksetupBin, "-setdnsservers", s, server); err != nil {
			_ = o.restoreDarwinDNS()
			return NamesState{Status: NamesNotSetUp, Method: method, Reason: err.Error()}
		}
	}
	o.flushDarwinDNS()
	return NamesState{Status: NamesOK, Method: method}
}

// restoreDarwinDNS writes back the DNS servers remembered by applyFullDarwin and removes the file. Without the
// file there is nothing to do.
func (o *osNames) restoreDarwinDNS() error {
	b, err := os.ReadFile(o.dnsRestorePath())
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	var saved map[string][]string
	if err := json.Unmarshal(b, &saved); err != nil {
		_ = os.Remove(o.dnsRestorePath())
		return errors.New("the DNS restore file is unreadable and was removed")
	}
	var first error
	for svc, servers := range saved {
		args := []string{"-setdnsservers", svc}
		if len(servers) == 0 {
			args = append(args, "Empty")
		} else {
			args = append(args, servers...)
		}
		if err := o.run("", networksetupBin, args...); err != nil && first == nil {
			first = err
		}
	}
	if first == nil {
		_ = os.Remove(o.dnsRestorePath())
	}
	o.flushDarwinDNS()
	return first
}

func (o *osNames) flushDarwinDNS() {
	_ = o.run("", "/usr/bin/dscacheutil", "-flushcache")
	_ = o.run("", "/usr/bin/killall", "-HUP", "mDNSResponder")
}
