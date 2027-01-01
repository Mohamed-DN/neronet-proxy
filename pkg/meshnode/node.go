package meshnode

import (
	"cmp"
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"math/rand/v2"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/sovereign/proxy/v4/internal/derpwire"
	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/bridge"
	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/crypto"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
	"github.com/sovereign/proxy/v4/pkg/posture"
	"github.com/sovereign/proxy/v4/pkg/standin"
	"github.com/sovereign/proxy/v4/pkg/transport"
	"golang.zx2c4.com/wireguard/tun"
)

const ClientVersion = "v4.0.0"

// Params is what the node binary reads from its flags and environment: the node itself reads neither.
type Params struct {
	SocksAddr  string
	HTTPAddr   string
	ControlURL string
	ControlCA  string
	// AllowInsecureControl lets the node use plain http to a control plane on another
	// machine: only for a laboratory (SOVEREIGN_ALLOW_INSECURE_CONTROL).
	AllowInsecureControl bool
	EnableExit           bool
	CountryCode          string
	Location             DeclaredLocation
	IdentityPath         string
	MaxBandwidthKbps     int
	DataplaneMode        string
	AWGListen            string
	VLESSPort            int
	VLESSSocksListen     string
	VLESSSocksAddr       string
	VLESSListen          string // where Xray binds, when it is not the public port
	VLESSAcceptProxy     bool
	XrayConfig           string
	SpikePeers           string
	OverlayEchoPort      int
	AnyWGPort            bool   // take another UDP port when the console's cannot be opened; not for a node others name by its port
	WGListenPort         uint16 // this node's WireGuard UDP port when the operator fixes it; 0 takes the console's
	StunServer           string
	// PublicEndpoint is where the operator says this node is reached over UDP, for a computer that sees only a private
	// address of its own, like most rented servers. Without a port it is the node's own.
	PublicEndpoint netip.AddrPort
	// WGPublishedPort is the UDP port of this computer that leads to a node in a container; 0 where they are the same.
	// Peers are told it beside the port the relays see, which nothing may let in.
	WGPublishedPort uint16
	// WGAlsoPort is a second UDP port whose packets are taken like those on the WireGuard port; 0 for none.
	WGAlsoPort uint16
	// WhoisSocket is the absolute path of a unix socket on which the node tells local services whose device an
	// overlay address is (whois.go); empty keeps it off. WhoisGroup is the group that may open it besides the
	// node's own account. WhoisUID, when it is not 0, is the user the socket is given to: the desktop app runs as
	// root for one person, and the programs of that person ask.
	WhoisSocket string
	WhoisGroup  string
	WhoisUID    int
	// StorageSocket is the absolute path of a unix socket on which a storage server on this computer says what is wrong
	// with it (storagealerts.go); empty keeps it off. WhoisGroup may open it too.
	StorageSocket string
	// DoorSocket and DoorServices are the absolute paths of the socket of the https door on this computer and of the file
	// with its pages (door.go). Both empty means there is none.
	DoorSocket, DoorServices string
	// EntranceSocket is the absolute path of a unix socket on which neronet-entrance on this computer brings visitors from
	// the internet (entrance.go); empty means there is none. EntranceGroup is the group that may open it besides the node's
	// own account.
	EntranceSocket, EntranceGroup string
	// NoEndpoints makes the node declare no UDP address to the control plane: peers can reach it only through a
	// relay, or by a path they learn from its own authenticated packets (ADR 0044). It is what the Android app is
	// by necessity (the system refuses it the interface list) and what a device that does not want peers to dial
	// it can ask for.
	NoEndpoints bool
	// PortMapping lets an administrator make the node ask its home router, with NAT-PMP or UPnP, to let packets for the
	// WireGuard port in (ADR 0083). Devices on mobile networks can then reach it directly.
	PortMapping  bool
	MetricsAddr  string
	DropListen   string
	DropDir      string
	DropMaxMiB   int
	DropQuotaMiB int
	DropMaxAge   string

	// What the binary reads from its environment (see env.go), so that the node reads none.
	ExitDNS   netip.AddrPort
	AWGParams *dataplane.AWGParams
	MeshDNS   bool
	// LANNetworks are the private networks whose things this node may open (lanshare.go); none by default.
	LANNetworks []netip.Prefix
	// LANWhole also lets it carry them whole (lannetwork.go).
	LANWhole LANWhole
	// LANOwn names the computer around a node in a container (lannetwork.go).
	LANOwn LANOwn
	// LANWakeSocket leads to the helper that wakes computers for a node in a container (lanwakehelper.go).
	LANWakeSocket string
	// PostQuantum is "preferred" (also when empty), "required" or "off": see postquantum.go.
	PostQuantum PostQuantumMode
	// PostQuantumProfiles says that this node serves stock WireGuard devices although PostQuantum is
	// "required". Their handshake is classical, and which peers they are is the control plane's
	// word, so by default such a node has none unless the owner's signed device list names them.
	PostQuantumProfiles bool
	// OnNames, when set, is given the names of every netmap the node applies (see NamesSink).
	OnNames                   NamesSink
	ProxyUsername             string
	ProxyPassword             string
	ProxyAllowUnauthenticated bool
	RegistrationToken         string
	EnrolmentKey              string
	// OnEnrolled runs once the control plane has accepted the registration; the binary uses it to
	// remove a single-use enrolment key file. May be nil.
	OnEnrolled func()

	// Keypair, when set, is the node's identity: it is used instead of the key file at IdentityPath, which
	// then only says where the node keeps its state (the stored netmap). The app holds its key in the system
	// key store and hands it over here.
	Keypair *crypto.Keypair

	// RequireRegistration makes a registration the control plane refuses (a removed or suspended app, an
	// unknown key) an error from Start. The binary leaves it off and runs standalone on its stored netmap,
	// as it always did; an app that is refused must say so and not pretend to be connected.
	RequireRegistration bool

	// Transport pins the node's WireGuard to one transport inside what the policy allows: "udp", "derp" (the
	// relay, TLS on 443) or "" for every allowed path. Handle.SetTransport changes it while the node runs.
	Transport string

	// ClientReport, when set, is asked for what the app says about its own connection on every heartbeat
	// (control.ClientTransport); nil, or a nil answer, sends nothing. A change in the answer sends a heartbeat at
	// once, so the console learns of a move from UDP to the relay without waiting for the next tick.
	ClientReport func() *control.ClientTransport

	// ExternalTUN, when set (with DataplaneMode "tun"), is a device the host app made and configured: Android's
	// VpnService hands the node its descriptor. The node creates, addresses and routes no interface of its own, and
	// closes this one when it stops.
	ExternalTUN tun.Device

	// Membership says whose signed device list the node obeys (membership.go).
	Membership MembershipParams

	// rotator, set by Run, lets the node replace its own key when asked and start again with it.
	rotator *identityRotator
	// startOver, set by Run, starts the node again: it could not register when it started and could now, and what the
	// control plane says does not fit the node that is running.
	startOver func(*registered)
	// registered is what a start uses instead of registering, once: the node has just done it.
	registered *registered
	// beatEvery replaces heartbeatInterval in tests.
	beatEvery time.Duration

	// Metrics is the collector this node counts into. Nil gives it one of its own, so that two nodes in
	// one process do not share counters; the binary passes the process-wide one.
	Metrics *NodeMetricsCollector
}

// DeclaredLocation is the operator's stated city and position (not measured).
type DeclaredLocation = declaredLocation

// BindLocationFlags binds the declared-location flags, as the binary does.
func BindLocationFlags(fs *flag.FlagSet) func() (DeclaredLocation, error) {
	return bindLocationFlags(fs)
}

// Options is what Start needs: the same values the binary hands to Run. It reads no flag and no
// environment variable.
type Options = Params

// Handle is a running node.
type Handle struct {
	nodeID *currentNodeID
	// assigned is the last registration that began the heartbeats, nil before there is one.
	assigned *atomic.Pointer[control.RegisterResponse]
	netmaps  *netmapHolder
	control  *control.Client
	pin      *transportPin
	proxies  []interface{ Close() error }
	closers  []func()
	once     sync.Once
}

// NodeID is the identifier the control plane assigned (it follows a re-enrolment); empty when the node
// runs standalone because registration failed.
func (h *Handle) NodeID() string { return h.nodeID.Get() }

// Overlay is the node's overlay addresses, empty when registration failed.
func (h *Handle) Overlay() (v4, v6 string) {
	reg := h.assigned.Load()
	if reg == nil {
		return "", ""
	}
	return reg.OverlayIPv4, reg.OverlayIPv6
}

// Ready is whether the node is registered and runs on a netmap: nothing before that is a connection.
func (h *Handle) Ready() bool { return h.NodeID() != "" && h.NetmapVersion() > 0 }

// NetmapVersion is the version of the netmap the node runs on, 0 before it has one.
func (h *Handle) NetmapVersion() uint64 {
	if m := h.netmaps.get(); m != nil {
		return m.Version()
	}
	return 0
}

// NetmapRefused is whether the control plane, asked for the netmap, last answered that this node may not have it.
// A failure of its own, or silence, is not a refusal.
func (h *Handle) NetmapRefused() bool {
	if h.control == nil {
		return false
	}
	status := h.control.NetmapStatus()
	return status == http.StatusUnauthorized || status == http.StatusForbidden
}

// Stop ends everything Start began: the local proxies first, then the rest in the reverse order.
func (h *Handle) Stop() {
	h.once.Do(func() {
		for _, c := range h.proxies {
			_ = c.Close()
		}
		for i := len(h.closers) - 1; i >= 0; i-- {
			h.closers[i]()
		}
	})
}

// Run is the node binary: it starts the node from the values in p and blocks until the process is
// asked to stop.
func Run(p Params) {
	if p.Metrics == nil {
		p.Metrics = globalNodeMetrics
	}
	// Asked for once the node is up: until then a signal ends the process at once, as it would any program.
	stop := sync.OnceValue(func() <-chan os.Signal {
		signals := make(chan os.Signal, 1)
		signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
		return signals
	})
	if err := runUntil(stop, p); err != nil {
		log.Fatal(err)
	}
	fmt.Println("Sovereign node stopped cleanly.")
}

// registered is a registration and the client that holds its credential.
type registered struct {
	key    [32]byte // the public key it was made with
	client *control.Client
	resp   *control.RegisterResponse
}

// runUntil keeps the node running until stop, starting it again whenever its key was replaced, or it registered after a
// start that could not and cannot go on as it is.
func runUntil(stop func() <-chan os.Signal, p Params) error {
	again := make(chan *registered, 1) // nil when the key was replaced
	p.startOver = func(reg *registered) {
		select {
		case again <- reg:
		default:
		}
	}
	required := p.RequireRegistration
	if p.Keypair == nil {
		p.rotator = newIdentityRotator(p.IdentityPath, func() { p.startOver(nil) })
	}
	h, err := Start(context.Background(), p)
	for {
		p.registered = nil
		if errors.Is(err, errIdentityReplaced) {
			<-again
		} else if err != nil {
			return err
		} else {
			select {
			case <-stop():
				log.Println("[SOVEREIGN-NODE] Shutting down mesh node...")
				h.Stop()
				return nil
			case p.registered = <-again:
				h.Stop()
			}
		}
		// The control plane knows this node: the pre-auth key that enrolled it is spent, or would count again.
		p.EnrolmentKey, p.OnEnrolled = "", nil
		// Its peers know a new key only from the control plane, so there is no running without an answer. With the old
		// key the stored document still serves, should the control plane be gone again.
		p.RequireRegistration = required || p.registered == nil
		if h, err = startAgain(stop(), p); h == nil && err == nil {
			return nil
		}
	}
}

// sameIdentity reports an error when the key a start would use now is not the one this node runs with.
func (p Params) sameIdentity(running *crypto.Keypair) error {
	if p.Keypair != nil {
		return nil
	}
	stored, err := readIdentity(p.IdentityPath)
	if err == nil && stored.PublicKey != running.PublicKey {
		err = errIdentityReplaced
	}
	return err
}

// startAgain starts a node that was already running, for as long as it takes: whatever is in the way (a control
// plane that is down, a port not yet free) was not there before, and ending the process would leave the machine
// without its network. It returns neither a node nor an error when it was asked to stop.
func startAgain(stop <-chan os.Signal, p Params) (*Handle, error) {
	type result struct {
		h   *Handle
		err error
	}
	for delay := time.Second; ; delay = min(2*delay, time.Minute) {
		ctx, cancel := context.WithCancel(context.Background())
		started := make(chan result, 1)
		go func() {
			h, err := Start(ctx, p)
			started <- result{h, err}
		}()
		select {
		case <-stop:
			cancel()
			if r := <-started; r.h != nil {
				r.h.Stop()
			}
			return nil, nil
		case r := <-started:
			if r.err == nil {
				r.h.closers = append([]func(){cancel}, r.h.closers...)
				return r.h, nil
			}
			cancel()
			if errors.Is(r.err, errIdentityReplaced) {
				return nil, r.err
			}
			log.Printf("[SOVEREIGN-NODE] The node could not start again: %v (trying again in %s)", r.err, delay)
			p.registered = nil
		}
		select {
		case <-stop:
			return nil, nil
		case <-time.After(delay):
		}
	}
}

// Start brings the node up and returns once it is running: the local proxies (when their addresses are
// set), registration with the control plane, the heartbeat loop, the WireGuard data plane and, when
// asked, the NeroDrop mailbox. It never ends the process and never waits for a signal; a failure is
// returned after whatever was already started has been stopped. The node runs until Stop, or until
// parent ends.
func Start(parent context.Context, p Params) (*Handle, error) {
	var proxies []interface{ Close() error }
	var closers []func()
	fail := func(err error) (*Handle, error) {
		for _, c := range proxies {
			_ = c.Close()
		}
		for i := len(closers) - 1; i >= 0; i-- {
			closers[i]()
		}
		return nil, err
	}
	log.Printf("[SOVEREIGN-NODE] Initializing SovereignMesh client daemon (%s)...", ClientVersion)

	postQuantum, err := ParsePostQuantumMode(string(p.PostQuantum))
	if err != nil {
		return fail(err)
	}
	if err := postQuantum.checkMethods(p); err != nil {
		return fail(err)
	}
	p.PostQuantum = postQuantum
	log.Printf("[SOVEREIGN-NODE] Hybrid post-quantum handshakes between nodes: %s", postQuantum)

	location := p.Location

	metrics := p.Metrics
	if metrics == nil {
		metrics = newNodeMetrics()
	}

	// Load, or create once, this node's identity keypair.
	keypair := p.Keypair
	if keypair == nil {
		finishReplacement(p.IdentityPath)
		keypair, err = loadOrCreateIdentity(p.IdentityPath)
		if err != nil {
			return fail(fmt.Errorf("Failed to establish node identity: %v", err))
		}
	}

	nodeID := control.GenerateNodeID(keypair.PublicKey)
	log.Printf("[SOVEREIGN-NODE] Node ID: %s", nodeID)
	log.Printf("[SOVEREIGN-NODE] Key fingerprint, to compare with the console before approving this device: %s", control.KeyFingerprint(keypair.PublicKey))

	// Initialize Netstack ACL Filter
	netfilter := acl.NewNetstackFilter()

	// Initialize Sandbox & Netstack Bridge
	policy := bridge.NewSandboxPolicyEngine(bridge.SandboxPolicyConfig{
		AllowLAN: false, // Strict RFC 1918 suppression
	})
	doh := bridge.NewDoHResolver(nil)
	guardian := bridge.NewGuardian(0)

	netstackBridge := bridge.NewNetstackBridge(policy, doh, guardian)

	// The local proxies. Credentials, when set, are required on both. A proxy that
	// listens beyond the loopback interface without them is an open relay into the
	// mesh and out of this host, so the node refuses to start that way unless told
	// to.
	proxyUser, proxyPass := p.ProxyUsername, p.ProxyPassword
	if proxyUser == "" && proxyPass == "" && !p.ProxyAllowUnauthenticated {
		for _, addr := range []string{p.SocksAddr, p.HTTPAddr} {
			if addr != "" && !isLoopbackListen(addr) {
				return fail(fmt.Errorf("Refusing to start: proxy listen address %s is not loopback and SOVEREIGN_PROXY_USERNAME/PASSWORD are unset (set SOVEREIGN_PROXY_ALLOW_UNAUTHENTICATED=true to accept an open proxy)", addr))
			}
		}
	}

	// Start Inbound SOCKS5 Proxy
	if p.SocksAddr != "" {
		socksSrv := bridge.NewSOCKS5Server(p.SocksAddr, netstackBridge)
		if proxyUser != "" || proxyPass != "" {
			socksSrv.SetCredentials(proxyUser, proxyPass)
		}
		if err := socksSrv.Start(); err != nil {
			return fail(fmt.Errorf("Failed to start SOCKS5 proxy on %s: %v", p.SocksAddr, err))
		}
		proxies = append(proxies, socksSrv)
		log.Printf("[SOVEREIGN-NODE] SOCKS5 Inbound ready on %s", p.SocksAddr)
	}

	// Start Inbound HTTP CONNECT Proxy
	if p.HTTPAddr != "" {
		httpSrv := bridge.NewHTTPProxyServer(p.HTTPAddr, netstackBridge)
		if proxyUser != "" || proxyPass != "" {
			httpSrv.SetCredentials(proxyUser, proxyPass)
		}
		if err := httpSrv.Start(); err != nil {
			return fail(fmt.Errorf("Failed to start HTTP proxy on %s: %v", p.HTTPAddr, err))
		}
		proxies = append(proxies, httpSrv)
		log.Printf("[SOVEREIGN-NODE] HTTP CONNECT Inbound ready on %s", p.HTTPAddr)
	}

	// Start Prometheus Metrics Exporter (if configured)
	metricsSrv, err := startMetricsServerFor(p.MetricsAddr, metrics)
	if err != nil {
		log.Printf("[SOVEREIGN-NODE] Warning: Failed to start metrics server on %s: %v", p.MetricsAddr, err)
	}
	if metricsSrv != nil {
		closers = append(closers, func() { _ = metricsSrv.Close() })
	}

	// Register with Control Plane
	ctrlClient, err := newControlClient(p.ControlURL, p.ControlCA, p.AllowInsecureControl)
	if err == nil && postQuantum == PostQuantumRequired {
		err = requireHybridControl(ctrlClient, p.ControlURL)
	}
	if err != nil {
		return fail(fmt.Errorf("Cannot set up the control plane connection: %v", err))
	}
	ctrlClient.SetAuthToken(p.RegistrationToken)
	if p.registered != nil && p.registered.key != keypair.PublicKey {
		p.registered = nil // the identity was replaced meanwhile, and nobody knows the new one yet
	}
	if p.registered != nil {
		ctrlClient = p.registered.client
	}
	// A pre-auth key from the console, as issued ("nnk1:<key>:<fingerprint>"). Either
	// this or the fleet token above enrols a new key; an enrolled node re-registers
	// with neither, by proving it holds its key.
	enrolment := enrolmentFor(keypair, p.EnrolmentKey)
	role := "CLIENT_ORIGIN"
	if p.EnableExit {
		role = "EXIT_BRIDGE"
	}

	ctx, cancel := context.WithCancel(parent)
	closers = append(closers, cancel)

	pin := &transportPin{}
	if err := pin.set(p.Transport); err != nil {
		return fail(err)
	}

	// The heartbeat loop starts as soon as registration succeeds; the data plane comes
	// up after it, because it needs the overlay addresses registration returned. This
	// is where the loop finds the netmap manager once it exists.
	netmaps := &netmapHolder{}
	countSessions := netmaps.tunnelSessions
	metrics.sessions.Store(&countSessions)
	ctrlClient.SetTelemetrySource(newTelemetrySampler(netmaps).snapshot)

	declaredCountry, countryErr := normaliseCountry(p.CountryCode)
	if countryErr != nil {
		return fail(fmt.Errorf("Invalid -country: %v", countryErr))
	}
	p.CountryCode = declaredCountry
	if declaredCountry == "" {
		log.Printf("[SOVEREIGN-NODE] No country set: this node's location is unknown and none is reported (set -country or SOVEREIGN_COUNTRY_CODE to state one)")
	} else {
		log.Printf("[SOVEREIGN-NODE] Country %s is self-declared by the operator, not measured", declaredCountry)
	}

	// The identifier the data plane starts with. Empty when registration failed, in
	// which case the node runs on its stored netmap or at default deny.
	dataplaneNodeID := ""

	dropEnabled := p.DropListen != ""
	awgAdvert, awgErr := awgListenPort(p.AWGListen)
	if awgErr != nil {
		return fail(fmt.Errorf("Invalid -awg-listen: %v", awgErr))
	}
	vlessAdvert := vlessAdvertisedPort(p.VLESSPort, p.VLESSSocksListen, p.VLESSSocksAddr, p.XrayConfig)
	// What the node says it can do, the same at enrolment and whenever it enrols again.
	declared := withMembership(withRotation(withVless(withAWG(withDrop(withHybrid(withLocation(capability(p.EnableExit, p.CountryCode, p.MaxBandwidthKbps), location), postQuantum), dropEnabled), awgAdvert, dataplane.AWGBuilt()), vlessAdvert), p.rotator), p.Membership)
	mode, _ := dataplane.ParseMode(p.DataplaneMode)
	if mode != dataplane.ModeOff && p.ExternalTUN == nil {
		declared = withLAN(declared, p.LANNetworks)
	}
	if mode != dataplane.ModeOff {
		carried := p.LANNetworks
		if p.ExternalTUN != nil {
			carried = nil
		}
		declared = withLANNetworks(declared, carried, p.LANWhole)
	}
	if mode != dataplane.ModeOff && p.MeshDNS {
		declared.Capabilities = append(slices.Clone(declared.Capabilities), ServiceNamesCapability)
		if p.ExternalTUN == nil {
			declared.Capabilities = append(declared.Capabilities, NameFilterCapability, SplitDNSCapability)
		}
	}
	if mode != dataplane.ModeOff {
		declared.Capabilities = append(slices.Clone(declared.Capabilities), ServiceAddressCapability, ServiceHomeAddressCapability, ServiceCheckCapability,
			PassEndCapability, RuleEndCapability, standin.Capability)
		if p.PortMapping && !p.NoEndpoints && !p.PublicEndpoint.Addr().IsValid() {
			declared.Capabilities = append(declared.Capabilities, RouterPortCapability)
		}
		if p.DoorSocket != "" {
			declared.Capabilities = append(declared.Capabilities, HTTPSDoorCapability, DoorLinksCapability)
		} else if p.EntranceSocket != "" { // never both (UseEntrance)
			declared.Capabilities = append(declared.Capabilities, WebEntranceCapability)
		}
	}
	storage := p.listenForStorage(ctx)
	declared = withStorage(declared, storage != nil)
	// Not a phone: its connection goes and comes, and it is in the pocket of the person to be told.
	var watch *serverWatch
	if p.ExternalTUN == nil && p.IdentityPath != "" {
		watch = newServerWatch(p.IdentityPath, ctrlClient.Answers)
		declared.Capabilities = append(slices.Clone(declared.Capabilities), ServerWatchCapability, WatchTelegramCapability)
		go watch.run(ctx)
	}
	declared = withDecoys(declared, mode != dataplane.ModeOff && p.ExternalTUN == nil)
	dropNode := &currentNodeID{}
	assigned := &atomic.Pointer[control.RegisterResponse]{}
	attempts, stopOnRefusal := 6, false
	if p.RequireRegistration {
		// A refusal is an answer, not an outage: waiting half a minute for it to change helps nobody.
		attempts, stopOnRefusal = 3, true
	} else if stored, err := readPersistedNetmap(netmapPathFor(p.IdentityPath)); err == nil && stored.fresh(time.Now()) {
		// There is something to run on meanwhile, and the node goes on asking (awaitRegistration).
		attempts = 2
	}
	var regResp *control.RegisterResponse
	if p.registered != nil {
		regResp = p.registered.resp
	} else {
		regResp, err = registerWithRetryN(ctx, ctrlClient, enrolment, role, declared, attempts, stopOnRefusal)
	}
	if p.rotator.recover(err) {
		return fail(errIdentityReplaced)
	}
	if err != nil && p.RequireRegistration {
		return fail(&RegistrationError{Err: err})
	}

	// online is what follows a registration, at the start or later: it adopts what the control plane assigned, begins the
	// heartbeats, and returns the node's identifier. When it came late the data plane is running already (takeOver).
	online := func(regResp *control.RegisterResponse, late bool) string {
		nodeID := nodeID
		assigned.Store(regResp)
		// Adopt the identifier the control plane assigned. Keeping the locally derived
		// one meant heartbeats were addressed to a node id the control plane had never
		// stored, so every update matched zero rows while still returning success.
		if regResp.AssignedNodeID != "" && regResp.AssignedNodeID != nodeID {
			log.Printf("[SOVEREIGN-NODE] Control plane assigned node ID %s (local was %s)", regResp.AssignedNodeID, nodeID)
			nodeID = regResp.AssignedNodeID
		}

		if regResp.OverlayIPv4 == "" {
			// A registration that returns no overlay address has not enrolled this node
			// into the mesh, whatever the HTTP status said. Failing loudly here is the
			// difference between a broken deployment and a silently useless one.
			log.Printf("[SOVEREIGN-NODE] ERROR: control plane accepted registration but assigned no overlay VIP; node cannot join the mesh")
		} else {
			log.Printf("[SOVEREIGN-NODE] Registered with control plane as %s. Assigned Overlay VIP: %s / %s", nodeID, regResp.OverlayIPv4, regResp.OverlayIPv6)
		}

		// Initial ACL and Route Sync
		if _, applies := netmaps.policyEpoch(); applies {
			// The policy in force came with the netmap, and another one could be older.
		} else if policy, _, syncErr := ctrlClient.SyncACLs(ctx, nodeID, 0); syncErr == nil && policy != nil {
			netfilter.UpdatePolicy(policy)
			log.Printf("[SOVEREIGN-NODE] Zero Trust ACL policy loaded (epoch: %d, outbound rules: %d)", policy.Epoch, len(policy.OutboundRules))
		}

		routesList, routeEpoch, routeErr := ctrlClient.SyncRoutes(ctx, nodeID, 0)
		if routeErr == nil {
			log.Printf("[SOVEREIGN-NODE] Subnet routes synced (epoch: %d, count: %d)", routeEpoch, len(routesList))
		}

		// Snapshot for the data plane's first fetch. The loop below may re-enrol and
		// reassign nodeID, and reading a variable another goroutine writes is a race
		// whatever the value turns out to be; the loop passes its own current id to
		// every later netmap fetch.
		firstID := nodeID
		dropNode.Set(nodeID)

		// Start periodic heartbeat and continuous posture attestation loop
		go func() {
			ticker := time.NewTicker(cmp.Or(p.beatEvery, heartbeatInterval))
			defer ticker.Stop()
			// A beat is also sent as soon as the node's relay homes change, so that its peers can reach it
			// through a relay without waiting for the next tick (heartbeat.go).
			beat := beatsOrHomeChanges(ctx, ticker.C, netmaps, homeWatchInterval, clientReportKey(p.ClientReport))
			// And as soon as the control plane has something new (changes.go).
			beat = either(ctx, beat, watchChanges(ctx, ctrlClient, netmaps.heldVersion, defaultChangeTiming))
			if late {
				// Nothing is new for a node that already holds the netmap in force, so this asks for its first beat: until
				// then the console shows it as away.
				first := make(chan struct{}, 1)
				first <- struct{}{}
				beat = either(ctx, beat, first)
			}

			isRootless := os.Geteuid() != 0
			var policyEpoch uint64 = regResp.PolicyEpoch
			var routeEpoch uint64 = regResp.RouteEpoch

			// Keys this node must stop talking to. Kept so a repeated delivery does
			// not trigger a re-sync on every heartbeat.
			revokedPeers := make(map[string]bool)

			for {
				select {
				case <-beat:
					att := buildAttestation(nodeID, p.CountryCode, isRootless, time.Now().UTC())

					// Report measured memory rather than a constant. The previous call
					// passed cpu=5, mem=32, battery=100 on every beat for every node, so
					// the console's resource graphs were drawing the same invented
					// numbers regardless of what the machine was doing.
					var memStats runtime.MemStats
					runtime.ReadMemStats(&memStats)
					memoryMB := uint32(memStats.Sys / (1024 * 1024))

					// CPU and battery are not measured yet. Zero says "unknown"; a
					// plausible-looking constant would not.
					const cpuPctUnmeasured = 0
					const batteryPctUnmeasured = 0

					var watched *control.WatchReport
					reportWatch := func(request *control.HeartbeatRequest) {
						watch.report(request)
						watched = request.ServerWatch
					}
					hbStart := time.Now()
					hbCtx, hbCancel := context.WithTimeout(ctx, 5*time.Second)
					hbResp, hbErr := ctrlClient.SendHeartbeatWithPosture(
						hbCtx, nodeID, netmaps.endpoints(), 0, cpuPctUnmeasured, memoryMB, batteryPctUnmeasured, false, att, netmaps.transportReport, netmaps.lanReport, storage.report, clientReportDecorator(p.ClientReport), reportWatch,
					)
					hbCancel()
					metrics.RecordHeartbeat(time.Since(hbStart), hbErr == nil, hbResp != nil && hbResp.IsQuarantined)

					if hbErr != nil {
						// The control plane has no row for this node: its database was
						// rebuilt, restored from a backup predating this enrolment, or
						// wiped. The identity on disk is still valid, so enrol again
						// rather than beating into the void until someone restarts the
						// process by hand.
						//
						// A refused credential asks for the same: it ended because the key was
						// last proved more than a day ago (ADR 0017), it expired while the node
						// was cut off, or the control plane lost the registration it belonged to.
						if errors.Is(hbErr, control.ErrNodeUnknown) || errors.Is(hbErr, control.ErrUnauthorized) {
							newID, reErr := reregister(ctx, ctrlClient, enrolment, role, declared, netmaps.endpoints())
							if p.rotator.recover(reErr) {
								return
							}
							if reErr != nil {
								log.Printf("[SOVEREIGN-NODE] Re-enrolment failed: %v", reErr)
								if errors.Is(reErr, control.ErrExcluded) {
									netmaps.exclude()
								}
								continue
							}

							if newID == nodeID {
								log.Printf("[SOVEREIGN-NODE] Proved this node's key to the control plane again")
							} else {
								log.Printf("[SOVEREIGN-NODE] Re-enrolled after the control plane lost this node: %s -> %s", nodeID, newID)
							}
							nodeID = newID
							dropNode.Set(newID)

							// The epochs belonged to the registration that no longer
							// exists. Resetting them makes the next sync a full one.
							policyEpoch = 0
							routeEpoch = 0
							continue
						}

						log.Printf("[SOVEREIGN-NODE] Heartbeat failed: %v", hbErr)
						if errors.Is(hbErr, control.ErrExcluded) {
							netmaps.exclude()
						}
						continue
					}

					netmaps.homes.heartbeat(time.Now())
					if !hbResp.Acknowledged {
						log.Printf("[SOVEREIGN-NODE] WARNING: control plane did not acknowledge heartbeat for %s", nodeID)
					}

					watch.answered(ctx, watched, hbResp.ServerWatch)
					netmaps.checkServices(ctx, ctrlClient, hbResp.ServiceChecks)
					netmaps.wakePorts(ctx, hbResp.WakePorts)

					// Asked for a new key. On success the node starts again with it, so this loop ends; on
					// failure it is asked again at the next beat.
					if hbResp.RotateKey {
						if err := p.rotator.rotate(ctx, ctrlClient, nodeID, keypair); err != nil {
							log.Printf("[SOVEREIGN-NODE] Replacing this node's key failed, it will be tried again: %v", err)
						} else {
							return
						}
					}

					// Revoked keys. The control plane has always carried this field and
					// nothing read it, so a revocation reached the database and the
					// console and never the data plane: the tunnel stayed up and the
					// withdrawn device stayed reachable.
					//
					// Applying the same revocation twice is harmless, which is why the
					// control plane sends a window rather than a per-node cursor.
					if len(hbResp.RevokedKeys) > 0 {
						newlyRevoked := 0
						for _, key := range hbResp.RevokedKeys {
							if !revokedPeers[key] {
								revokedPeers[key] = true
								newlyRevoked++
								log.Printf("[SOVEREIGN-NODE] Peer key revoked: %.16s...", key)
							}
						}

						if newlyRevoked > 0 {
							// Force a policy and route re-sync. The control plane already
							// excludes revoked peers when it compiles, so pulling fresh
							// state is what actually removes them here -- and it reuses a
							// path that is already tested rather than mutating the active
							// policy in place.
							log.Printf("[SOVEREIGN-NODE] %d peer key(s) revoked, re-syncing policy and routes", newlyRevoked)
							policyEpoch = 0
							routeEpoch = 0
						}
					}

					if hbResp.IsQuarantined {
						log.Printf("[SOVEREIGN-NODE] ⚠️ WARNING: Node is QUARANTINED by control plane! Reason: %s", hbResp.QuarantineReason)
					}

					// Update ACLs if epoch advanced. With a data plane the policy comes with the netmap.
					if held, applies := netmaps.policyEpoch(); applies {
						policyEpoch = held
						metrics.UpdateEpochs(policyEpoch, routeEpoch)
					} else if hbResp.PolicyEpoch > policyEpoch {
						syncCtx, syncCancel := context.WithTimeout(ctx, 5*time.Second)
						newPol, newEp, syncErr := ctrlClient.SyncACLs(syncCtx, nodeID, policyEpoch)
						syncCancel()
						if syncErr == nil && newPol != nil {
							netfilter.UpdatePolicy(newPol)
							policyEpoch = newEp
							metrics.UpdateEpochs(policyEpoch, routeEpoch)
							log.Printf("[SOVEREIGN-NODE] Updated ACL policy to epoch %d", policyEpoch)
						}
					}

					// The data plane's own update path: revocations reach the device at
					// once, and a newer netmap version is fetched and applied whole.
					// The two epoch syncs below stay for a node running without a data
					// plane, which sees no netmap version at all.
					netmaps.onHeartbeat(ctx, nodeID, hbResp)

					// Update routes if epoch advanced
					if hbResp.RouteEpoch > routeEpoch {
						rCtx, rCancel := context.WithTimeout(ctx, 5*time.Second)
						newRoutes, newEp, rErr := ctrlClient.SyncRoutes(rCtx, nodeID, routeEpoch)
						rCancel()
						if rErr == nil {
							routeEpoch = newEp
							metrics.UpdateEpochs(policyEpoch, routeEpoch)
							log.Printf("[SOVEREIGN-NODE] Updated subnet routes to epoch %d (count: %d)", routeEpoch, len(newRoutes))
						}
					}

				case <-ctx.Done():
					return
				}
			}
		}()
		return firstID
	}

	if err != nil {
		log.Printf("[SOVEREIGN-NODE] Warning: Initial control plane registration failed: %v (operating in local standalone mode)", err)
		leaveIfExcluded(err, p.IdentityPath)
		if p.startOver != nil {
			go func() {
				register := func() (*control.RegisterResponse, error) {
					return registerWithRetryN(ctx, ctrlClient, enrolment, role, declared, 1, true)
				}
				resp := awaitRegistration(ctx, register, netmaps, p.rotator, cmp.Or(p.beatEvery, heartbeatInterval))
				if resp == nil {
					return
				}
				if p.OnEnrolled != nil {
					p.OnEnrolled()
				}
				// A start over ends every session and every connection through this node, so it is only for a node that
				// has to become another one.
				err := p.sameIdentity(keypair)
				if err == nil {
					err = netmaps.takeOver(ctx, cmp.Or(resp.AssignedNodeID, nodeID), resp)
				}
				if err == nil {
					log.Printf("[SOVEREIGN-NODE] The control plane knows this node as it is: going on without a new start")
					online(resp, true)
				} else if ctx.Err() == nil {
					log.Printf("[SOVEREIGN-NODE] Starting again: %v", err)
					p.startOver(&registered{key: keypair.PublicKey, client: ctrlClient, resp: resp})
				}
			}()
		}
	} else {
		if p.OnEnrolled != nil {
			p.OnEnrolled()
		}
		dataplaneNodeID = online(regResp, false)
	}

	// The WireGuard data plane. Off unless -dataplane names a mode, in which case the
	// SOCKS5 and HTTP proxies start routing overlay destinations through it and the
	// node runs on the netmap the control plane serves.
	dpOpts := p.operatorOptions()
	dpOpts.Keypair = keypair
	dpOpts.Control = ctrlClient
	dpOpts.NodeID = dataplaneNodeID
	dpOpts.Registration = regResp
	dpOpts.Netfilter = netfilter
	dpOpts.Bridge = netstackBridge
	dpOpts.Netmaps = netmaps
	dpOpts.Pin = pin
	stopDataplane, dpErr := startDataplane(ctx, dpOpts)
	if dpErr != nil {
		return fail(fmt.Errorf("Failed to start data plane: %v", dpErr))
	}
	closers = append(closers, stopDataplane)

	if dropEnabled {
		maxAge, ageErr := time.ParseDuration(p.DropMaxAge)
		if ageErr != nil || maxAge <= 0 {
			return fail(fmt.Errorf("Invalid -drop-max-age %q: want a positive duration such as 168h", p.DropMaxAge))
		}
		stopDrop, dropErr := startDrop(ctx, dropOptions{
			Listen:     p.DropListen,
			Dir:        p.DropDir,
			MaxBytes:   int64(p.DropMaxMiB) << 20,
			QuotaBytes: int64(p.DropQuotaMiB) << 20,
			MaxTTL:     maxAge,
			Key:        dropKeySource(keypair.PrivateKey, ctrlClient.GetChallenge),
			NodeID:     dropNode,
		})
		if dropErr != nil {
			return fail(fmt.Errorf("Failed to start the NeroDrop mailbox: %v", dropErr))
		}
		closers = append(closers, stopDrop)
	}

	return &Handle{nodeID: dropNode, assigned: assigned, netmaps: netmaps, control: ctrlClient, pin: pin, proxies: proxies, closers: closers}, nil
}

// heartbeatInterval is how often the node tells the control plane it is alive.
const heartbeatInterval = 15 * time.Second

// osReleasePath is the file the OS version is read from on Linux. It is a variable
// so a test can point it at a fixture without root.
var osReleasePath = "/etc/os-release"

// capability describes what this node offers the mesh.
//
// Every field here used to be a constant in the binary: IP class "RESIDENTIAL" and an
// uplink of 50,000 kbps were reported by a container in a data centre as readily as by
// a laptop. Nothing on the node measures either, so both are declared or absent.
func capability(enableExit bool, countryCode string, maxBandwidthKbps int) control.CapabilityDesc {
	kbps := 0
	if maxBandwidthKbps > 0 {
		kbps = maxBandwidthKbps
	}

	return control.CapabilityDesc{
		Transports:   transport.Built(),
		Capabilities: []string{derpwire.Capability},
		Enabled:      enableExit,
		CountryCode:  countryCode,
		// The node cannot tell a residential line from a data centre one. UNKNOWN is
		// in the schema's CHECK constraint precisely for this.
		IPClass:          "UNKNOWN",
		ASN:              0,
		MaxBandwidthKbps: uint32(kbps),
	}
}

// buildAttestation assembles the posture attestation sent with each heartbeat.
//
// It reports only what this process can establish. Host disk encryption and firewall
// state are left nil because nothing measures them yet, and a nil travels to the
// control plane as JSON null; the previous code sent `true` for both on every beat
// from every node, which is what made the console describe the whole fleet as
// hardened without a single measurement.
func buildAttestation(nodeID, countryCode string, isRootless bool, now time.Time) *posture.PeerAttestation {
	return &posture.PeerAttestation{
		NodeID:        nodeID,
		OSName:        runtime.GOOS,
		OSVersion:     detectOSVersion(),
		ClientVersion: ClientVersion,
		CountryCode:   countryCode,
		// Not measured: the node does not resolve its own ASN.
		ASN:            0,
		DiskEncrypted:  nil,
		FirewallActive: nil,
		IsRootless:     isRootless,
		TimestampUTC:   now,
	}
}

// detectOSVersion returns the host OS version, or "" when it cannot be established.
//
// Linux is the only platform with a location worth reading; elsewhere, and on any
// read or parse failure, the answer is "not measured" rather than a guess.
func detectOSVersion() string {
	if runtime.GOOS != "linux" {
		return ""
	}

	raw, err := os.ReadFile(osReleasePath)
	if err != nil {
		return ""
	}
	return parseOSReleaseVersionID(string(raw))
}

// parseOSReleaseVersionID extracts VERSION_ID from os-release content.
//
// The format is defined by os-release(5): KEY=VALUE per line, the value optionally
// quoted. An absent or empty VERSION_ID yields "", which means not measured.
func parseOSReleaseVersionID(content string) string {
	for _, line := range strings.Split(content, "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "VERSION_ID=") {
			continue
		}

		value := strings.TrimSpace(strings.TrimPrefix(line, "VERSION_ID="))
		value = strings.Trim(value, `"'`)
		return value
	}
	return ""
}

// loadOrCreateIdentity reads this node's keypair from disk, creating it on first run.
//
// The identity used to be generated on every start. A node's id and public key derive
// from it, so each restart enrolled as a brand new node: the control plane accumulated
// one dead row per restart, each holding an overlay address that was never released,
// and none of them could be correlated with the device they actually came from.
//
// An identity that changes is not an identity. A path that cannot be written is a
// fatal error rather than a silent fall back to an ephemeral key, because that would
// reintroduce the same problem while looking like it worked.
func loadOrCreateIdentity(path string) (*crypto.Keypair, error) {
	if path == "" {
		return nil, errors.New("no identity path configured")
	}

	stored, err := readIdentity(path)
	if err == nil {
		log.Printf("[SOVEREIGN-NODE] Loaded identity from %s", path)
		return stored, nil
	}

	if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}

	generated, err := crypto.GenerateKeypair()
	if err != nil {
		return nil, err
	}

	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, fmt.Errorf("cannot create directory for %s: %w", path, err)
	}
	if err := writeIdentity(path, generated.PrivateKey); err != nil {
		return nil, fmt.Errorf("cannot write identity to %s: %w", path, err)
	}

	log.Printf("[SOVEREIGN-NODE] Generated a new identity at %s", path)
	return generated, nil
}

// readIdentity reads a stored key. A file that does not exist is os.ErrNotExist.
func readIdentity(path string) (*crypto.Keypair, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("cannot read identity at %s: %w", path, err)
	}
	if len(raw) != crypto.KeySize {
		return nil, fmt.Errorf("%w: %s is %d bytes, expected %d", errIdentityUnusable, path, len(raw), crypto.KeySize)
	}
	var priv [crypto.KeySize]byte
	copy(priv[:], raw)
	pub, err := crypto.DH(priv, curve25519Basepoint)
	if err != nil {
		return nil, fmt.Errorf("%w: %s: %w", errIdentityUnusable, path, err)
	}
	return &crypto.Keypair{PrivateKey: priv, PublicKey: pub}, nil
}

// writeIdentity stores a key so that a power cut leaves either no file or the whole key: a control plane that has
// accepted a key this node then loses would lock the node out.
func writeIdentity(path string, private [crypto.KeySize]byte) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".identity-*") // mode 0600
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.Write(private[:])
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if err := os.Rename(f.Name(), path); err != nil {
		return err
	}
	syncDir(filepath.Dir(path))
	return nil
}

// curve25519Basepoint is the generator, used to recover a public key from a stored
// private one.
var curve25519Basepoint = [crypto.KeySize]byte{9}

// newControlClient builds the control plane client, pinned to the CA in caPath when one
// is given. A CA file that cannot be read is fatal rather than a fall back to the
// system roots: an operator who named a CA expects the connection to be checked
// against it, and a silent fall back would not tell them it is not.
//
// An http address of another machine stops the node: it would send its enrolment secret
// and its credential in clear. allowInsecure is the explicit way around, for a laboratory.
func newControlClient(url, caPath string, allowInsecure bool) (*control.Client, error) {
	if caPath == "" {
		client := control.NewClient(url)
		if err := control.CheckURL(url); err != nil {
			if !allowInsecure || !errors.Is(err, control.ErrInsecureURL) {
				return nil, err
			}
			client.AllowInsecureURL()
			log.Printf("[SOVEREIGN-NODE] WARNING: the control plane is reached over plain http (SOVEREIGN_ALLOW_INSECURE_CONTROL): anyone on the path can read this node's credential")
		}
		return client, nil
	}
	pemBytes, err := os.ReadFile(caPath)
	if err != nil {
		return nil, fmt.Errorf("cannot read the control plane CA at %s: %w", caPath, err)
	}
	return control.NewClientWithCA(url, pemBytes)
}

// nodeEnrolment is what a registration needs besides the role and capability: the
// keypair, whose private half proves the node holds it, and the pre-auth key, if any.
type nodeEnrolment struct {
	keypair    *crypto.Keypair
	preauthKey string
}

func enrolmentFor(keypair *crypto.Keypair, preauthKey string) nodeEnrolment {
	return nodeEnrolment{keypair: keypair, preauthKey: strings.TrimSpace(preauthKey)}
}

// register enrols the key. endpoints are where the node can be reached right now, nil
// before the data plane has discovered any; the control plane keeps what it already
// stores when the list is empty.
func (e nodeEnrolment) register(ctx context.Context, client *control.Client, role string, cap control.CapabilityDesc, endpoints []control.EndpointDesc) (*control.RegisterResponse, error) {
	return client.RegisterWithProof(ctx, e.keypair.PrivateKey, e.keypair.PublicKey, role, endpoints, cap, e.preauthKey)
}

// registerWithRetry enrols the node, retrying while the control plane is not answering
// yet.
//
// One attempt was not enough. A failed registration leaves the node standalone for the
// rest of its life -- the heartbeat loop only starts once it has succeeded -- so a
// control plane that was still warming up, or six nodes enrolling into it at the same
// instant, cost the node every update the control plane would ever have sent it. The
// whole fleet came up on whatever it had stored and never heard from the control plane
// again.
//
// The per-attempt deadline is unchanged; what was missing was the second attempt.
func registerWithRetry(
	ctx context.Context,
	client *control.Client,
	enrolment nodeEnrolment,
	role string,
	cap control.CapabilityDesc,
) (*control.RegisterResponse, error) {
	return registerWithRetryN(ctx, client, enrolment, role, cap, 6, false)
}

// registerWithRetryN is registerWithRetry with the number of attempts, and with the choice to stop at
// the first refusal (a 401, 403 or 409 from the control plane) instead of trying again.
func registerWithRetryN(
	ctx context.Context,
	client *control.Client,
	enrolment nodeEnrolment,
	role string,
	cap control.CapabilityDesc,
	attempts int,
	stopOnRefusal bool,
) (*control.RegisterResponse, error) {

	delay := time.Second
	var lastErr error

	for attempt := 1; attempt <= attempts; attempt++ {
		regCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		resp, err := enrolment.register(regCtx, client, role, cap, nil)
		cancel()
		if err == nil {
			if attempt > 1 {
				log.Printf("[SOVEREIGN-NODE] Registered on attempt %d", attempt)
			}
			return resp, nil
		}

		lastErr = err
		if attempt == attempts || errors.Is(err, control.ErrKeyRotated) || errors.Is(err, control.ErrExcluded) || (stopOnRefusal && (&RegistrationError{Err: err}).Refused()) {
			break
		}
		log.Printf("[SOVEREIGN-NODE] Registration attempt %d/%d failed: %v (retrying in %s)", attempt, attempts, err, delay)

		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(delay):
		}

		delay *= 2
		if delay > 15*time.Second {
			delay = 15 * time.Second
		}
	}

	return nil, lastErr
}

// awaitRegistration goes on asking, for as long as it takes, after a start that could not register: the control plane was
// down, or had put the node out of the mesh. It answers nil when ctx ended first, or when the node starts again with
// another key.
func awaitRegistration(ctx context.Context, register func() (*control.RegisterResponse, error), netmaps *netmapHolder, rotator *identityRotator, every time.Duration) *control.RegisterResponse {
	reason := ""
	for wait := every; ; {
		select {
		case <-ctx.Done():
			return nil
		// Spread, because after a power cut every node of a site asks from one address.
		case <-time.After(wait/2 + rand.N(wait)):
		}
		resp, err := register()
		if err == nil {
			log.Printf("[SOVEREIGN-NODE] Registered with the control plane")
			return resp
		}
		if ctx.Err() != nil {
			return nil
		}
		status := (&RegistrationError{Err: err}).Status()
		now := "no answer"
		switch {
		case errors.Is(err, control.ErrExcluded):
			netmaps.exclude()
			now, wait = "excluded", every
		case status == http.StatusTooManyRequests:
			now, wait = "too many requests", min(2*wait, 4*every)
		case (&RegistrationError{Err: err}).Refused():
			// A key that is not accepted: the answer rarely changes, and the control plane records every refusal.
			now, wait = "refused", min(2*wait, 20*every)
		default:
			if status != 0 {
				now = "status " + strconv.Itoa(status)
			}
			wait = every
		}
		if now != reason {
			log.Printf("[SOVEREIGN-NODE] Still not registered: %v (asking again, the next lines only when the reason changes)", err)
			reason = now
		}
		if rotator.recover(err) {
			return nil
		}
	}
}

// reregister enrols this node again using the identity it already holds.
//
// The keypair is unchanged, so the control plane recognises the same device and
// assigns it a fresh overlay address. It is the same call made at startup, kept
// separate so the heartbeat loop can reach it.
func reregister(
	ctx context.Context,
	client *control.Client,
	enrolment nodeEnrolment,
	role string,
	cap control.CapabilityDesc,
	endpoints []control.EndpointDesc,
) (string, error) {
	regCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	// The endpoints the data plane already knows go with it. Without them the control
	// plane had no address for this node until its next heartbeat, and every peer that
	// fetched its netmap in between could not start a handshake with it.
	// First by its key alone, which is all the control plane needs of a node it knows. The pre-auth key is spent by
	// now, or is a reusable one that would count one use more; only a control plane that lost the node needs it.
	known := enrolment
	known.preauthKey = ""
	resp, err := known.register(regCtx, client, role, cap, endpoints)
	if err != nil && enrolment.preauthKey != "" && !errors.Is(err, control.ErrKeyRotated) &&
		(&RegistrationError{Err: err}).Refused() {
		resp, err = enrolment.register(regCtx, client, role, cap, endpoints)
	}
	if err != nil {
		return "", err
	}

	if resp.AssignedNodeID == "" {
		return "", errors.New("control plane assigned no node id")
	}
	if resp.OverlayIPv4 == "" {
		return "", errors.New("control plane assigned no overlay address")
	}

	return resp.AssignedNodeID, nil
}

// isLoopbackListen reports whether a listen address accepts connections only from
// this host. An empty host (":1080") listens on every interface.
func isLoopbackListen(addr string) bool {
	host, _, err := net.SplitHostPort(addr)
	if err != nil || host == "" {
		return false
	}
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// operatorOptions is what the operator set, as the data plane takes it. A setting that is read and
// advertised but not handed over here is a feature the console offers and the node never runs, which
// is what happened to VLESS: options_test.go compares the two field by field.
func (p Params) operatorOptions() dataplaneOptions {
	return dataplaneOptions{
		Mode:            p.DataplaneMode,
		SpikeConfig:     p.SpikePeers,
		EchoPort:        uint16(p.OverlayEchoPort),
		WGListenPort:    p.WGListenPort,
		AnyWGPort:       p.AnyWGPort,
		StunServer:      p.StunServer,
		PublicEndpoint:  p.PublicEndpoint,
		WGPublishedPort: p.WGPublishedPort,
		WGAlsoPort:      p.WGAlsoPort,
		WhoisSocket:     p.WhoisSocket,
		DoorSocket:      p.DoorSocket,
		DoorServices:    p.DoorServices,
		EntranceSocket:  p.EntranceSocket,
		EntranceGroup:   p.EntranceGroup,
		WhoisGroup:      p.WhoisGroup,
		WhoisUID:        p.WhoisUID,
		NoEndpoints:     p.NoEndpoints,
		PortMapping:     p.PortMapping,
		IdentityPath:    p.IdentityPath,
		Keypair:         p.Keypair,
		ExitEnabled:     p.EnableExit,
		AWGListen:       p.AWGListen,
		ExitDNS:         p.ExitDNS,
		AWGParams:       p.AWGParams,
		MeshDNS:         p.MeshDNS,
		LANNetworks:     p.LANNetworks,
		LANWhole:        p.LANWhole,
		LANOwn:          p.LANOwn,
		LANWakeSocket:   p.LANWakeSocket,
		PostQuantum:     p.PostQuantum,

		PostQuantumProfiles: p.PostQuantumProfiles,

		OnNames:     p.OnNames,
		ExternalTUN: p.ExternalTUN,
		Membership:  p.Membership,

		VLESSSocksListen: p.VLESSSocksListen,
		VLESSSocksAddr:   p.VLESSSocksAddr,
		VLESSListen:      p.VLESSListen,
		VLESSAcceptProxy: p.VLESSAcceptProxy,
		XrayConfig:       p.XrayConfig,
	}
}
