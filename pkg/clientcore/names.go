package clientcore

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/dns/dnsmessage"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dns"
	"github.com/sovereign/proxy/v4/pkg/meshnode"
)

// Mesh names for the whole computer (ADR 0034). The service answers them itself at the mesh resolver
// address on the tunnel interface, from the names of the netmap in force, and points the system at that
// address for the mesh domains only. A mesh name the netmap does not have is answered NXDOMAIN by the same
// resolver: it is never relayed to any other one. Everything else is refused (REFUSED), so the other
// resolvers of the system keep answering it.

// MeshResolverAddr is where the service answers mesh names. It is the address the gateway answers on for
// stock WireGuard devices, so a name means the same thing on every device.
const MeshResolverAddr = "100.100.100.100"

// Names states.
const (
	NamesOff      = "off"
	NamesOK       = "ok"
	NamesNotSetUp = "not_set_up"
)

// NamesState is what the person is told about mesh names on this computer.
type NamesState struct {
	Status string `json:"status"`
	Method string `json:"method,omitempty"`
	Reason string `json:"reason,omitempty"`
}

var defaultDomains = []string{"mesh", "neronet"}

// osNames sets the resolver of the system up and takes it down. Every step is a command of the host's own
// tools, so that a test can see exactly what would be done.
type osNames struct {
	run func(stdin, name string, args ...string) error
	// output runs a command and returns what it printed (macOS reads the DNS servers of a network service with it).
	output            func(name string, args ...string) (string, error)
	have              func(name string) bool
	resolvedRunning   func() bool
	resolvconfManaged func() bool
	// windows selects the Windows way of doing everything here (NRPT, netsh); newOSNames sets it from the
	// host, tests set it to see the commands without a Windows machine.
	windows bool
	// darwin selects the macOS way (files in /etc/resolver, ifconfig); resolverDir is where they go ("" is
	// /etc/resolver, a directory of a test otherwise).
	darwin      bool
	resolverDir string
	// dnsRestore is where the DNS servers of the network services are remembered during a full-tunnel exit on macOS
	// ("" is the state directory of the app, a path of a test otherwise).
	dnsRestore string
}

func newOSNames() *osNames {
	return &osNames{
		windows: runtime.GOOS == "windows",
		darwin:  runtime.GOOS == "darwin",
		run: func(stdin, name string, args ...string) error {
			cmd := exec.Command(name, args...)
			if stdin != "" {
				cmd.Stdin = strings.NewReader(stdin)
			}
			var out bytes.Buffer
			cmd.Stdout, cmd.Stderr = &out, &out
			if err := cmd.Start(); err != nil {
				return err
			}
			done := make(chan error, 1)
			go func() { done <- cmd.Wait() }()
			select {
			case err := <-done:
				if err != nil {
					return fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, strings.TrimSpace(out.String()))
				}
				return nil
			case <-time.After(15 * time.Second):
				_ = cmd.Process.Kill()
				return fmt.Errorf("%s %s: timed out", name, strings.Join(args, " "))
			}
		},
		output: func(name string, args ...string) (string, error) {
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			b, err := exec.CommandContext(ctx, name, args...).CombinedOutput()
			return string(b), err
		},
		have: func(name string) bool { _, err := exec.LookPath(name); return err == nil },
		resolvedRunning: func() bool {
			_, err := os.Stat("/run/systemd/resolve/io.systemd.Resolve")
			return err == nil
		},
		resolvconfManaged: func() bool {
			if target, err := os.Readlink("/etc/resolv.conf"); err == nil {
				return strings.Contains(target, "resolvconf")
			}
			b, err := os.ReadFile("/etc/resolv.conf")
			return err == nil && bytes.Contains(bytes.ToLower(b), []byte("resolvconf"))
		},
	}
}

// linkEntry is the name of our entry in resolvconf. It is a local resolver's name ("lo." first), because
// resolvconf puts local resolvers ahead of the interfaces of the network, and that order is what keeps a
// mesh name from reaching the network's resolver before ours has answered it.
func linkEntry(string) string { return "lo.neronet" }

// apply points the system at server for domains, on link only. systemd-resolved first (per link, the mesh
// domains only, never the default route), then resolvconf when it owns /etc/resolv.conf. With neither it
// touches nothing and says why.
func (o *osNames) apply(link, server string, domains []string) NamesState {
	if o.windows {
		return o.applyWindows(server, domains)
	}
	if o.darwin {
		return o.applyDarwin(server, domains)
	}
	if len(domains) == 0 {
		domains = defaultDomains
	}
	switch {
	case o.have("resolvectl") && o.resolvedRunning():
		route := []string{domains[0]}
		for _, d := range domains[1:] {
			route = append(route, "~"+d)
		}
		steps := [][]string{
			{"dns", link, server},
			append([]string{"domain", link}, route...),
			{"default-route", link, "no"},
		}
		for _, s := range steps {
			if err := o.run("", "resolvectl", s...); err != nil {
				_ = o.run("", "resolvectl", "revert", link)
				return NamesState{Status: NamesNotSetUp, Method: "systemd-resolved", Reason: err.Error()}
			}
		}
		return NamesState{Status: NamesOK, Method: "systemd-resolved"}
	case o.have("resolvconf"):
		if !o.resolvconfManaged() {
			return NamesState{Status: NamesNotSetUp, Method: "resolvconf",
				Reason: "resolvconf is installed but /etc/resolv.conf is not managed by it, so changing it would replace the resolvers the system already has"}
		}
		// An entry left by a service that was killed is replaced, not stacked.
		_ = o.run("", "resolvconf", "-d", linkEntry(link))
		conf := "nameserver " + server + "\nsearch " + strings.Join(domains, " ") + "\n"
		if err := o.run(conf, "resolvconf", "-a", linkEntry(link)); err != nil {
			return NamesState{Status: NamesNotSetUp, Method: "resolvconf", Reason: err.Error()}
		}
		return NamesState{Status: NamesOK, Method: "resolvconf"}
	}
	return NamesState{Status: NamesNotSetUp, Reason: "neither systemd-resolved nor resolvconf was found; mesh names resolve through the app's own proxy only"}
}

// applyFull points the whole system at server: every name goes there, none stays with the resolvers of
// the network. It is what a full-tunnel exit needs, where the exit answers (mesh names from the netmap,
// the rest from its own resolver).
func (o *osNames) applyFull(link, server string) NamesState {
	if o.windows {
		return o.applyFullWindows(server)
	}
	if o.darwin {
		return o.applyFullDarwin(server)
	}
	switch {
	case o.have("resolvectl") && o.resolvedRunning():
		steps := [][]string{{"dns", link, server}, {"domain", link, "~."}, {"default-route", link, "yes"}}
		for _, s := range steps {
			if err := o.run("", "resolvectl", s...); err != nil {
				_ = o.run("", "resolvectl", "revert", link)
				return NamesState{Status: NamesNotSetUp, Method: "systemd-resolved", Reason: err.Error()}
			}
		}
		return NamesState{Status: NamesOK, Method: "systemd-resolved"}
	case o.have("resolvconf"):
		if !o.resolvconfManaged() {
			return NamesState{Status: NamesNotSetUp, Method: "resolvconf",
				Reason: "resolvconf is installed but /etc/resolv.conf is not managed by it, so changing it would replace the resolvers the system already has"}
		}
		_ = o.run("", "resolvconf", "-d", linkEntry(link))
		if err := o.run("nameserver "+server+"\n", "resolvconf", "-a", linkEntry(link)); err != nil {
			return NamesState{Status: NamesNotSetUp, Method: "resolvconf", Reason: err.Error()}
		}
		return NamesState{Status: NamesOK, Method: "resolvconf"}
	}
	return NamesState{Status: NamesNotSetUp, Reason: "neither systemd-resolved nor resolvconf was found; names go to the resolvers of the network"}
}

// remove takes back what apply set, and only that: other settings are not read, let alone written.
func (o *osNames) remove(link string) error {
	if o.windows {
		return o.removeWindows()
	}
	if o.darwin {
		err := o.removeDarwin()
		if e := o.restoreDarwinDNS(); e != nil && err == nil {
			err = e
		}
		// Also the address of the resolver, which an earlier service that was killed may have left on lo0.
		_ = o.delLoopbackAlias()
		return err
	}
	switch {
	case o.have("resolvectl") && o.resolvedRunning():
		return o.run("", "resolvectl", "revert", link)
	case o.have("resolvconf"):
		return o.run("", "resolvconf", "-d", linkEntry(link))
	}
	return nil
}

// NameService answers mesh names and keeps the system pointed at itself while the tunnel is up.
type NameService struct {
	os     *osNames
	listen func(addr string) (net.PacketConn, error)
	// listenTCP serves the same answers over TCP, where a client goes when a UDP answer was truncated.
	listenTCP func(addr string) (net.Listener, error)
	srv       *dns.Server

	mu      sync.Mutex
	conn    net.PacketConn
	tcp     net.Listener
	link    string
	domains []string
	applied bool
	remote  bool // pointed at an exit (StartRemote): nothing is served here
	state   NamesState
}

// NewHostNameService builds the service for the real machine.
func NewHostNameService() *NameService { return NewNameService(newOSNames()) }

// NewNameService builds the service on a given way of configuring the system.
func NewNameService(o *osNames) *NameService {
	return &NameService{
		os:        o,
		listen:    func(addr string) (net.PacketConn, error) { return net.ListenPacket("udp4", addr) },
		listenTCP: func(addr string) (net.Listener, error) { return net.Listen("tcp4", addr) },
		srv:       dns.NewServer(dns.Config{SingleAnswer: true}),
		domains:   append([]string(nil), defaultDomains...),
		state:     NamesState{Status: NamesOff},
	}
}

// Sink is what the node calls with the names of every netmap it applies.
func (n *NameService) Sink() meshnode.NamesSink {
	return func(doc *control.NetmapResponse, peers []control.NetmapPeer) {
		if doc == nil {
			// Nothing holds: every mesh name is unknown, and an unknown one is refused.
			n.srv.UpdateNetmap(control.NetmapSelf{}, nil, nil)
			return
		}
		n.srv.UpdateNetmap(doc.Self, peers, doc.DNS)
		var domains []string
		if doc.DNS != nil {
			for _, d := range doc.DNS.SearchDomains {
				if d = strings.ToLower(strings.Trim(d, ".")); d != "" {
					domains = append(domains, d)
				}
			}
		}
		if len(domains) == 0 {
			domains = defaultDomains
		}
		n.mu.Lock()
		defer n.mu.Unlock()
		if strings.Join(domains, " ") == strings.Join(n.domains, " ") {
			return
		}
		n.domains = domains
		if n.applied && !n.remote {
			n.state = n.os.apply(n.link, MeshResolverAddr, domains)
		}
	}
}

// Start gives link the resolver address, serves on it and points the system at it. A failure is not an
// error: the tunnel does not depend on names, so it is reported in State instead.
func (n *NameService) Start(link string) error {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.conn != nil {
		return nil
	}
	notSetUp := func(reason string) error {
		n.state = NamesState{Status: NamesNotSetUp, Reason: reason}
		return nil
	}
	if err := n.os.addResolverAddr(link); err != nil {
		return notSetUp(err.Error())
	}
	conn, err := n.listenResolver()
	if err != nil {
		return notSetUp("the mesh resolver cannot listen on " + MeshResolverAddr + ":53: " + err.Error())
	}
	// TCP is for truncated answers; without it UDP still works, so its absence is not a failure.
	tcp, _ := n.listenTCP(net.JoinHostPort(MeshResolverAddr, "53"))
	st := n.os.apply(link, MeshResolverAddr, n.domains)
	if st.Status != NamesOK {
		_ = conn.Close()
		if tcp != nil {
			_ = tcp.Close()
		}
		n.state = st
		return nil
	}
	n.conn, n.tcp, n.link, n.applied, n.state = conn, tcp, link, true, st
	go n.serve(conn)
	if tcp != nil {
		go n.serveTCP(tcp)
	}
	return nil
}

// StartRemote is Start for a full-tunnel exit: nothing is served here, the system is pointed at the mesh
// resolver address through the tunnel, and the exit answers. A failure is reported in State.
func (n *NameService) StartRemote(link string) error {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.conn != nil || n.applied {
		return nil
	}
	st := n.os.applyFull(link, MeshResolverAddr)
	n.state = st
	if st.Status == NamesOK {
		n.link, n.applied, n.remote = link, true, true
	}
	return nil
}

// Stop takes the settings of the system back and closes the resolver. It can be called any number of times.
func (n *NameService) Stop() {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.conn == nil && !n.applied {
		return
	}
	if n.applied {
		_ = n.os.remove(n.link)
	}
	if n.conn != nil {
		_ = n.conn.Close()
		// The address Start gave the interface goes with the resolver: left on it, it is a local address, and
		// a system pointed at an exit's resolver on the same address would ask nobody (found end to end).
		_ = n.os.delResolverAddr(n.link)
	}
	if n.tcp != nil {
		_ = n.tcp.Close()
	}
	n.conn, n.tcp, n.applied, n.remote = nil, nil, false, false
	n.state = NamesState{Status: NamesOff}
}

// ClearStale removes what an earlier service of ours left behind on link when it was killed: a resolver
// entry that points at an address which is gone. Nothing is reported; there is usually nothing to remove.
func (n *NameService) ClearStale(link string) { _ = n.os.remove(link) }

// State is what the person is told.
func (n *NameService) State() NamesState {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.state
}

func (n *NameService) addr() net.Addr {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.conn == nil {
		return nil
	}
	return n.conn.LocalAddr()
}

func (n *NameService) tcpAddr() net.Addr {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.tcp == nil {
		return nil
	}
	return n.tcp.Addr()
}

// answer is the one place that decides what a query gets, for UDP and TCP alike. It returns nil for
// bytes that are not a query to answer.
//
//   - a name of the mesh gets its address, or NXDOMAIN when the netmap does not have it;
//   - a single-label name the netmap does not have is REFUSED, not NXDOMAIN: it may be a short name of the
//     home network (nas, printer), which the next resolver of the system answers as it would without
//     NeroNet. A name under a mesh domain is never asked elsewhere, so there NXDOMAIN stays;
//   - everything else is REFUSED.
func (n *NameService) answer(query []byte) []byte {
	reply, forward := n.srv.AnswerFor(query, nil)
	if reply == nil {
		return nil
	}
	if forward || (isNXDomain(reply) && singleLabel(query)) {
		return refusedReply(query)
	}
	return reply
}

func isNXDomain(reply []byte) bool {
	var m dnsmessage.Message
	return m.Unpack(reply) == nil && m.RCode == dnsmessage.RCodeNameError
}

func singleLabel(query []byte) bool {
	var m dnsmessage.Message
	if m.Unpack(query) != nil || len(m.Questions) == 0 {
		return false
	}
	name := strings.TrimSuffix(m.Questions[0].Name.String(), ".")
	return name != "" && !strings.Contains(name, ".")
}

// fitUDP returns reply if it fits max bytes, and otherwise the header and question with the truncated
// bit set, which makes the client ask again over TCP.
func fitUDP(reply []byte, max int) []byte {
	if len(reply) <= max {
		return reply
	}
	var m dnsmessage.Message
	if m.Unpack(reply) != nil {
		return reply[:max]
	}
	m.Answers, m.Authorities, m.Additionals = nil, nil, nil
	m.Truncated = true
	out, err := m.Pack()
	if err != nil {
		return reply[:max]
	}
	return out
}

func (n *NameService) serveTCP(l net.Listener) {
	for {
		c, err := l.Accept()
		if err != nil {
			return
		}
		go func() {
			defer c.Close()
			_ = c.SetDeadline(time.Now().Add(10 * time.Second))
			for {
				var hdr [2]byte
				if _, err := io.ReadFull(c, hdr[:]); err != nil {
					return
				}
				q := make([]byte, int(hdr[0])<<8|int(hdr[1]))
				if _, err := io.ReadFull(c, q); err != nil {
					return
				}
				reply := n.answer(q)
				if reply == nil || len(reply) > 65535 {
					return
				}
				if _, err := c.Write(append([]byte{byte(len(reply) >> 8), byte(len(reply))}, reply...)); err != nil {
					return
				}
			}
		}()
	}
}

func (n *NameService) serve(conn net.PacketConn) {
	buf := make([]byte, 4096)
	for {
		k, from, err := conn.ReadFrom(buf)
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return
			}
			continue
		}
		reply := n.answer(append([]byte(nil), buf[:k]...))
		if reply == nil {
			continue
		}
		reply = fitUDP(reply, 512)
		_, _ = conn.WriteTo(reply, from)
	}
}

func refusedReply(query []byte) []byte {
	var m dnsmessage.Message
	if err := m.Unpack(query); err != nil || len(m.Questions) == 0 {
		return nil
	}
	out, err := (&dnsmessage.Message{
		Header:    dnsmessage.Header{ID: m.ID, Response: true, OpCode: m.OpCode, RecursionDesired: m.RecursionDesired, RCode: dnsmessage.RCodeRefused},
		Questions: m.Questions[:1],
	}).Pack()
	if err != nil {
		return nil
	}
	return out
}
