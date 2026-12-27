package clientcore

import (
	"context"
	"errors"
	"fmt"
	"log"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
	"github.com/sovereign/proxy/v4/pkg/meshnode"
	"golang.zx2c4.com/wireguard/tun"
)

// ErrHostMustReconfigure is what SetExit says to a host that owns the interface when the choice changes what the
// interface must carry (everything, or only the mesh): the host sets it up again and connects again.
var ErrHostMustReconfigure = errors.New("the interface must be set up again for this exit choice")

// ErrSuspended is what a Tunnel returns when the console ended the app's approval in a way a new
// approval puts right (a blocked device, a changed password, an expired lifetime). The installation and
// its keys are still good: the person signs in again and the same device comes back.
var ErrSuspended = errors.New("this device's approval ended; sign in again")

// MeshConfig says where the node reaches the control plane and where it keeps its state. It carries
// no key: the installation key is the Core's, handed to the tunnel at every Up.
type MeshConfig struct {
	// ControlURL is the console's address, and ControlCAPath a PEM file of the only CA trusted for it
	// (empty uses the system roots).
	ControlURL    string
	ControlCAPath string

	// NoEndpoints makes the node declare no UDP address to the console (meshnode.Options.NoEndpoints). The Android app
	// has none to declare; the lab uses it to stand in for a phone.
	NoEndpoints bool
	// PortMapping is meshnode.Options.PortMapping.
	PortMapping bool

	// WhoisSocket, when set, is a unix socket on which this computer's own programs ask whose device is calling
	// (docs/WHOIS.md): sharing the screen needs it. It is given to WhoisUID, the person the app belongs to.
	WhoisSocket string
	WhoisUID    int

	// StateDir holds the node's stored netmap, so that it can start on the last document it had.
	StateDir string

	// DataplaneMode is "netstack" (userspace, needs no privilege, reached through SocksAddr) or "tun"
	// (a kernel interface, needs the right to create one). Empty means netstack.
	DataplaneMode string

	// SocksAddr, when set, is a loopback SOCKS5 proxy that carries a program's traffic into the mesh
	// (netstack mode). Empty starts none.
	SocksAddr string

	// The choice of path (tunnel_transport.go); zero values mean the defaults, a negative UDPStale turns the
	// watch for a quiet UDP path off.
	UDPWait      time.Duration // UDP with no handshake for this long counts as blocked (8 s)
	RetryInitial time.Duration // first try of UDP again after moving to the relay (15 s)
	RetryMax     time.Duration // the tries double up to this (5 min)
	RetryWindow  time.Duration // how long one try, or one move to the relay, is given (30 s)
	UDPStale     time.Duration // on UDP, no handshake for this long moves to the relay (3 min)
	ExitStale    time.Duration // an exit with no handshake for this long is not answering (3 min)

	// Network names the network the machine is on, for the memory of what worked there. Nil asks the host
	// (default gateway and Wi-Fi name); "" means unknown and nothing is remembered.
	Network func() string

	// TUN, when set, is how a host that makes the interface itself gives the node one (Android: the VpnService
	// creates the interface and hands over its descriptor). Every Up asks for a device and the node runs on it as
	// it is: the tunnel creates no interface, sets no route, resolver or firewall, and the host is responsible for
	// what the interface carries. It implies the "tun" data plane mode. The device is closed when the node stops.
	TUN func() (tun.Device, error)

	// OnNames, with TUN, is given the mesh names of every netmap the node applies, for a host that answers
	// them itself (the Android app answers them inside its interface).
	OnNames meshnode.NamesSink
}

// nodeHandle is what MeshTunnel needs of a running node: meshnode.Handle, or a fake in a test.
type nodeHandle interface {
	Stop()
	Ready() bool
	NodeID() string
}

// MeshTunnel is the Tunnel the app uses: it starts the node agent's own code (pkg/meshnode), registered
// as the person's installation, and stops it. Only the plain WireGuard method exists; the WebSocket and
// AmneziaWG methods are not wired into the app, so Available says so and the connection order skips them
// instead of pretending.
type MeshTunnel struct {
	cfg   MeshConfig
	start func(ctx context.Context, o meshnode.Options) (nodeHandle, error)
	poll  time.Duration

	// names resolves mesh names for the whole computer; only a tunnel with an interface (tun mode) has one.
	names *NameService

	// ks is the kill switch; only a tunnel with an interface (tun mode) has one.
	ks *ksController

	// routes puts everything into the tunnel for a full-tunnel exit; only tun mode has them.
	routes *exitRoutes

	// xm guards what the netmap tells about the exit.
	xm        sync.Mutex
	exitNode  string // the exit this tunnel was asked for; empty: none
	exitSeen  bool   // the netmap in force has it as a peer that routes everything
	exitKey   string // its WireGuard public key (hex), from the netmap
	exitSince time.Time
	exitLive  string // ExitAnswering or ExitNotAnswering once measured, "" before
	onChanged func()

	// declarable says whether this computer has an address a peer could dial; it is read before the node starts, to
	// decide whether the first handshake may go over every path (meshnode.HasDeclarableAddress; tests replace it).
	declarable func() bool

	// mem remembers, per network, the method that worked (netmemory.go).
	mem *netMemory

	// sm guards the method in force and the supervisor of the path (tunnel_transport.go).
	sm         sync.Mutex
	method     Method
	since      time.Time // when the method in force began
	udpReason  string    // why UDP was left, while on the relay
	unverified bool
	cancelSup  context.CancelFunc

	mu sync.Mutex
	h  nodeHandle
}

// NewMeshTunnel builds the tunnel for a configuration.
func NewMeshTunnel(cfg MeshConfig) (*MeshTunnel, error) {
	if cfg.ControlURL == "" || cfg.StateDir == "" {
		return nil, errors.New("clientcore: a control URL and a state directory are required")
	}
	network := cfg.Network
	if network == nil {
		network = hostNetworkID
	}
	t := &MeshTunnel{
		cfg:        cfg,
		declarable: meshnode.HasDeclarableAddress,
		poll:       100 * time.Millisecond,
		mem:        newNetMemory(cfg.StateDir, network),
		start: func(ctx context.Context, o meshnode.Options) (nodeHandle, error) {
			h, err := meshnode.Start(ctx, o)
			if err != nil {
				return nil, err
			}
			return h, nil
		},
	}
	if cfg.DataplaneMode == "tun" && cfg.TUN == nil {
		t.names = NewHostNameService()
		// The kill switch is nftables on Linux, WFP filters on Windows and pf on macOS; where there is none the state
		// says "unsupported" rather than "off". The full-tunnel routes are Linux-only (policy routing).
		if sw := hostSwitch(cfg.StateDir); sw != nil {
			t.ks = newKSController(sw, cfg.StateDir)
		}
		if runtime.GOOS == "linux" {
			t.routes = newExitRoutes(runCommand)
			t.routes.hasIPv6 = dataplane.KernelHasIPv6
		}
	}
	return t, nil
}

// tunInterface is the name the data plane gives its kernel interface (nero0; utun233 on macOS).
const tunInterface = dataplane.DefaultInterfaceName

// ClearStale removes the settings an earlier run of this service left in the system when it was killed.
// The service calls it once at start.
func (t *MeshTunnel) ClearStale() {
	if t.names != nil {
		t.names.ClearStale(tunInterface)
	}
	if t.routes != nil {
		// Rules and routes outlive a service that was killed.
		_ = t.routes.Remove()
	}
	if t.ks != nil {
		// Lockdown is put back; for any other mode a table a killed service left is removed.
		if err := t.ks.Restore(); err != nil {
			log.Printf("clientcore: kill switch at start: %v", err)
		}
	}
}

// Exit status: whether the exit the person chose is in the netmap that is in force. With an exit chosen
// and none in the netmap the routes stay, so nothing leaves the open way; the state says it is waiting.
//
// Active only says "in the netmap". Once the data plane can be asked, the state says what is true: the exit has
// completed a WireGuard handshake recently (answering) or has not (not answering).
const (
	ExitActive       = control.ExitStateActive
	ExitWaiting      = control.ExitStateWaiting
	ExitAnswering    = control.ExitStateAnswering
	ExitNotAnswering = control.ExitStateNotAnswering

	defaultExitStale = 3 * time.Minute  // WireGuard rekeys every 2 minutes while traffic flows
	exitGrace        = 30 * time.Second // after the exit appears in the netmap, no handshake yet is not a failure
)

// ExitStatus is "" with no exit chosen, otherwise ExitWaiting, ExitActive, ExitAnswering or ExitNotAnswering.
func (t *MeshTunnel) ExitStatus() string {
	t.xm.Lock()
	defer t.xm.Unlock()
	switch {
	case t.exitNode == "":
		return ""
	case t.exitSeen && t.exitLive != "":
		return t.exitLive
	case t.exitSeen:
		return ExitActive
	}
	return ExitWaiting
}

// OnChange registers a function to call when what the tunnel reports (exit status) changes.
func (t *MeshTunnel) OnChange(f func()) {
	t.xm.Lock()
	t.onChanged = f
	t.xm.Unlock()
}

func (t *MeshTunnel) setExitNode(id string, seen bool) {
	t.xm.Lock()
	changed := t.exitNode != id || t.exitSeen != seen
	if t.exitNode != id || !seen {
		t.exitLive, t.exitKey = "", ""
	}
	if seen && (!t.exitSeen || t.exitNode != id) {
		t.exitSince = time.Now()
	}
	t.exitNode, t.exitSeen = id, seen
	f := t.onChanged
	t.xm.Unlock()
	if changed && f != nil {
		f()
	}
}

// observe is told the peers of every netmap the node applies.
func (t *MeshTunnel) observe(peers []control.NetmapPeer) {
	t.xm.Lock()
	id := t.exitNode
	t.xm.Unlock()
	if id == "" {
		return
	}
	seen := false
	key := ""
	for _, p := range peers {
		if p.NodeID != id {
			continue
		}
		for _, ip := range p.AllowedIPs {
			if ip == "0.0.0.0/0" {
				seen = true
				key = p.PublicKeyHex
			}
		}
	}
	t.setExitNode(id, seen)
	t.xm.Lock()
	if seen {
		t.exitKey = key
	}
	t.xm.Unlock()
}

// refreshExit decides from what the data plane holds whether the exit is answering: it has completed a WireGuard
// handshake within ExitStale. An exit that appeared in the netmap a moment ago and has not handshaken yet is not
// blamed (exitGrace). It tells the interface when the answer changes.
func (t *MeshTunnel) refreshExit(paths []meshnode.PathObservation, now time.Time) {
	stale := orDuration(t.cfg.ExitStale, defaultExitStale)
	t.xm.Lock()
	if t.exitNode == "" || !t.exitSeen || t.exitKey == "" {
		t.xm.Unlock()
		return
	}
	var hs time.Time
	for _, o := range paths {
		if strings.EqualFold(o.PublicKey, t.exitKey) && o.LastHandshake.After(hs) {
			hs = o.LastHandshake
		}
	}
	live := ""
	switch {
	case !hs.IsZero() && now.Sub(hs) <= stale:
		live = ExitAnswering
	case hs.IsZero() && now.Sub(t.exitSince) < exitGrace:
		live = ""
	default:
		live = ExitNotAnswering
	}
	changed := live != t.exitLive
	t.exitLive = live
	f := t.onChanged
	t.xm.Unlock()
	if changed && f != nil {
		f()
	}
}

// ClientReport is what the app tells the console about its own connection with every heartbeat: the method in
// force, since when, why UDP was left, and the state of the exit. Nil while no method is in force.
func (t *MeshTunnel) ClientReport() *control.ClientTransport {
	t.sm.Lock()
	m, since, reason := t.method, t.since, t.udpReason
	t.sm.Unlock()
	c := &control.ClientTransport{SinceUnix: since.Unix(), ExitState: t.ExitStatus()}
	switch m {
	case MethodWireGuard:
		c.Method = control.ClientMethodUDP
	case MethodWireGuardWSS:
		c.Method = control.ClientMethodRelay
		c.UDPFailedReason = reason
	default:
		return nil
	}
	return c
}

// UDPFailedReason is why the app left UDP (a control.UDPFailed* value), empty while it is on UDP.
func (t *MeshTunnel) UDPFailedReason() string {
	t.sm.Lock()
	defer t.sm.Unlock()
	if t.method != MethodWireGuardWSS {
		return ""
	}
	return t.udpReason
}

// SetExit changes the exit of a connected tunnel without taking it down: nothing is removed between one
// exit and the next, so there is no moment when traffic could leave the open way (until the new exit is
// in the netmap, packets for the old one have no peer to go to and are dropped). Clearing it takes the
// routes, the resolver and the full-tunnel kill switch back in one go. With no tunnel up it does nothing:
// the choice applies at the next Up.
func (t *MeshTunnel) SetExit(ctx context.Context, nodeID string, allowLAN bool) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.h == nil {
		return nil
	}
	if t.cfg.TUN != nil {
		// The host owns the routes. Moving from one exit to another changes none; starting or leaving an exit does.
		t.xm.Lock()
		prev := t.exitNode
		t.xm.Unlock()
		if (nodeID == "") != (prev == "") {
			return ErrHostMustReconfigure
		}
		if nodeID != "" && nodeID != prev {
			t.setExitNode(nodeID, false)
		}
		return nil
	}
	if t.ks != nil {
		t.ks.SetAllowLAN(allowLAN)
	}
	t.xm.Lock()
	prev := t.exitNode
	t.xm.Unlock()
	switch {
	case nodeID == "" && prev != "":
		t.setExitNode("", false)
		if t.routes != nil {
			_ = t.routes.Remove()
		}
		if t.names != nil {
			t.names.Stop()
			_ = t.names.Start(tunInterface)
		}
		if t.ks != nil {
			return t.ks.SetTunnel(true, false)
		}
	case nodeID != "" && prev == "":
		return t.startExit(nodeID)
	case nodeID != "" && nodeID != prev:
		t.setExitNode(nodeID, false)
	}
	return nil
}

// startExit puts a connected tunnel on a full-tunnel exit. Callers hold t.mu.
func (t *MeshTunnel) startExit(nodeID string) error {
	if t.routes == nil {
		return errNoExit()
	}
	if t.ks != nil {
		if err := t.ks.SetTunnel(true, true); err != nil {
			return fmt.Errorf("the kill switch could not be armed: %w", err)
		}
	}
	if err := t.routes.Install(); err != nil {
		if t.ks != nil {
			_ = t.ks.SetTunnel(true, false)
		}
		return err
	}
	t.setExitNode(nodeID, false)
	if t.names != nil {
		t.names.Stop()
		_ = t.names.StartRemote(tunInterface)
	}
	return nil
}

// Names says whether mesh names resolve for the whole computer, and how.
func (t *MeshTunnel) Names() NamesState {
	if t.names == nil {
		return NamesState{Status: NamesOff}
	}
	return t.names.State()
}

// Available is true for the two WireGuard methods: over UDP, and over the relay. Whether the relay is offered to
// this device is the console's policy, known only once the node has its netmap, so it is checked when the method
// is tried and reported there; AmneziaWG is not wired into the app.
func (t *MeshTunnel) Available(m Method) bool { return m == MethodWireGuard || m == MethodWireGuardWSS }

// KillSwitch is what the kill switch is doing. A tunnel with no interface (netstack mode) has none, and
// says so: "unsupported" is the truth, not "off".
func (t *MeshTunnel) KillSwitch() KillSwitchState {
	if t.ks == nil {
		return KillSwitchUnknown
	}
	return t.ks.State()
}

// SetKillSwitchMode and KillSwitchMode are the person's choice (see KillSwitchMode).
func (t *MeshTunnel) SetKillSwitchMode(m KillSwitchMode) error {
	if t.ks == nil {
		return errNoKillSwitch()
	}
	return t.ks.SetMode(m)
}

// KillSwitchMode is the mode in force.
func (t *MeshTunnel) KillSwitchMode() KillSwitchMode {
	if t.ks == nil {
		return ""
	}
	return t.ks.Mode()
}

// Up starts the node as the installation (its key, its registration) and returns once it runs on a
// netmap, or ctx ends. The node's own lifetime is not ctx's: ctx bounds one attempt of the connection
// order, and the node must outlive it.
func (t *MeshTunnel) Up(ctx context.Context, req UpRequest) error {
	pin, ok := pinFor(req.Method)
	if !ok {
		return fmt.Errorf("connection method %q is not available on this device", req.Method)
	}
	if req.Key == nil {
		return errors.New("clientcore: the tunnel needs the installation key")
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	upBegan := time.Now()
	t.stopSupervisor()
	t.setMethod("", false)
	if t.names != nil {
		t.names.Stop()
	}
	if t.routes != nil {
		_ = t.routes.Remove()
	}
	if t.h != nil {
		t.h.Stop()
		t.h = nil
	}
	mode := t.cfg.DataplaneMode
	if mode == "" {
		mode = "netstack"
	}
	if t.cfg.TUN != nil {
		mode = "tun"
	}
	if req.ExitNodeID != "" && t.routes == nil && t.cfg.TUN == nil {
		return errNoExit()
	}
	var hostDev tun.Device
	if t.cfg.TUN != nil {
		var derr error
		if hostDev, derr = t.cfg.TUN(); derr != nil {
			return derr
		}
	}
	t.setExitNode(req.ExitNodeID, false)
	// A node that has nothing to declare starts on every path, so that its first handshake is raced over UDP and the
	// relay and not sent over UDP alone and repeated five seconds later (ADR 0044). A forced UDP order keeps the pin.
	startPin := pin
	preOpen := req.Method == MethodWireGuard && !req.Forced && !req.Unverified && (t.cfg.NoEndpoints || !t.declarable())
	if preOpen {
		startPin = ""
	}
	var onNames meshnode.NamesSink
	if t.cfg.OnNames != nil {
		hostNames := t.cfg.OnNames
		onNames = func(doc *control.NetmapResponse, peers []control.NetmapPeer) {
			hostNames(doc, peers)
			t.observe(peers)
		}
	}
	if t.names != nil {
		sink := t.names.Sink()
		onNames = func(doc *control.NetmapResponse, peers []control.NetmapPeer) {
			sink(doc, peers)
			t.observe(peers)
		}
	}
	h, err := t.start(context.Background(), meshnode.Options{
		OnNames:             onNames,
		SocksAddr:           t.cfg.SocksAddr,
		ControlURL:          t.cfg.ControlURL,
		ControlCA:           t.cfg.ControlCAPath,
		IdentityPath:        filepath.Join(t.cfg.StateDir, "node-state"),
		DataplaneMode:       mode,
		Transport:           startPin,
		AnyWGPort:           true, // nobody dials a device by a port written down somewhere
		NoEndpoints:         t.cfg.NoEndpoints,
		PortMapping:         t.cfg.PortMapping,
		WhoisSocket:         t.cfg.WhoisSocket,
		WhoisUID:            t.cfg.WhoisUID,
		ClientReport:        t.ClientReport,
		Keypair:             req.Key,
		MeshDNS:             true,
		RequireRegistration: true,
		ExternalTUN:         hostDev,
	})
	if err != nil {
		if hostDev != nil {
			// Closing a device the node never took is harmless; one it took is already closed.
			_ = hostDev.Close()
		}
		var re *meshnode.RegistrationError
		if errors.As(err, &re) {
			switch {
			case re.Revoked():
				return ErrRevoked
			case re.Suspended():
				return ErrSuspended
			}
		}
		return err
	}
	tick := time.NewTicker(t.poll)
	defer tick.Stop()
	for !h.Ready() {
		select {
		case <-ctx.Done():
			r, ok := h.(interface{ NetmapRefused() bool })
			refused := ok && r.NetmapRefused()
			h.Stop()
			if refused {
				return fmt.Errorf("%w: %w", ErrNotAdmitted, ctx.Err())
			}
			return fmt.Errorf("%w: %w", ErrNoNetmap, ctx.Err())
		case <-tick.C:
		}
	}
	// Which path works is a matter of evidence: a peer that completed a handshake over it. A node that cannot say
	// (a fake, a build without the paths) is taken as it is.
	pn, canProve := h.(pathNode)
	proven := false
	method := req.Method
	udpFailed := ""
	if req.Method == MethodWireGuardWSS {
		udpFailed = req.UDPFailed
	}
	// A node with nothing to declare gets no UDP wait it cannot win (ADR 0044), unless the order is forced to UDP.
	open := false
	if canProve && !req.Unverified && !req.Forced && req.Method == MethodWireGuard && pn.TransportAllowed(pin) {
		if d, ok := h.(endpointDeclarer); ok && !d.DeclaresEndpoints() {
			open = true
		}
	}
	if preOpen && !open && canProve {
		// The node turned out to have something to declare after all (or UDP is not on offer): it is where the method
		// puts it, on UDP alone.
		_ = pn.SetTransport(pin)
	}
	if open {
		m, p, err := t.proveOpen(ctx, pn, upBegan)
		if err != nil {
			h.Stop()
			t.setExitNode("", false)
			return err
		}
		method, proven = m, p
		if method == MethodWireGuardWSS {
			udpFailed = control.UDPFailedNoHandshake
		}
	} else if canProve && !req.Unverified {
		p, err := t.prove(ctx, pn, req.Method)
		if err != nil {
			h.Stop()
			t.setExitNode("", false)
			return err
		}
		proven = p
	}
	fullTunnel := req.ExitNodeID != ""
	if t.ks != nil {
		t.ks.SetAllowLAN(req.AllowLAN)
		if err := t.ks.SetTunnel(true, fullTunnel); err != nil {
			// The person asked for a kill switch and it is not there: a tunnel that looks protected and is
			// not is worse than no tunnel.
			h.Stop()
			_ = t.ks.SetTunnel(false, false)
			t.setExitNode("", false)
			return fmt.Errorf("the kill switch could not be armed: %w", err)
		}
	}
	if fullTunnel && t.routes != nil {
		if err := t.routes.Install(); err != nil {
			// An exit whose routes are not there would send its traffic the open way.
			h.Stop()
			if t.ks != nil {
				_ = t.ks.SetTunnel(false, false)
			}
			t.setExitNode("", false)
			return err
		}
	}
	t.h = h
	t.sm.Lock()
	t.udpReason = udpFailed
	t.sm.Unlock()
	t.setMethod(method, canProve && !proven)
	// UDP that worked is remembered at once. The relay is remembered only once a return to UDP has failed
	// (tunnel_transport.go): a device that has just joined is unknown to its peers for up to one heartbeat, so
	// a first UDP attempt can fail on a network that does not block UDP.
	if proven && method == MethodWireGuard {
		t.remember(method)
	}
	if canProve {
		t.startSupervisor(pn, method, !proven)
	}
	if t.names != nil && fullTunnel {
		_ = t.names.StartRemote(tunInterface)
	} else if t.names != nil {
		// Not fatal: the tunnel does not depend on names, and the state says what did not work.
		_ = t.names.Start(tunInterface)
	}
	return nil
}

// Down stops the node.
func (t *MeshTunnel) Down(context.Context) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.stopSupervisor()
	t.setMethod("", false)
	if t.names != nil {
		t.names.Stop()
	}
	if t.routes != nil {
		// Before the node and before the kill switch: the switch is still armed, so nothing leaves in between.
		_ = t.routes.Remove()
	}
	t.setExitNode("", false)
	if t.h != nil {
		t.h.Stop()
		t.h = nil
	}
	if t.ks != nil {
		// A deliberate Down: only lockdown stays.
		return t.ks.SetTunnel(false, false)
	}
	return nil
}

// runCommand runs a command of the host and reports a failure with what it printed.
func runCommand(stdin, name string, args ...string) error {
	return newOSNames().run(stdin, name, args...)
}
