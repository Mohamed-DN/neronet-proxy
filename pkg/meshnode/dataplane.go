package meshnode

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"net/netip"
	"os"
	"path/filepath"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/bridge"
	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/crypto"
	"github.com/sovereign/proxy/v4/pkg/crypto/pskepoch"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
	"github.com/sovereign/proxy/v4/pkg/transport"
	"golang.zx2c4.com/wireguard/tun"
)

// dataplaneOptions is everything the data plane needs from main.
type dataplaneOptions struct {
	Mode        string
	SpikeConfig string

	// EchoPort, when non-zero, answers TCP on this node's overlay address. It is how
	// the fleet scenarios prove reachability, and it is subject to the same filter as
	// everything else, so it answers only what the policy permits.
	EchoPort uint16

	// WGListenPort, when non-zero, is the WireGuard UDP port this node binds instead of the one the console
	// names for every node. Two nodes on one computer (the Windows end-to-end test) cannot share a port, and
	// a node in a rootless container must not use the one that is published for it.
	WGListenPort uint16
	AnyWGPort    bool // Params.AnyWGPort

	// StunServer, when set, is asked for this node's reflexive address so peers
	// behind other networks have a candidate to try.
	StunServer string

	// PublicEndpoint is Params.PublicEndpoint.
	PublicEndpoint netip.AddrPort

	WGPublishedPort uint16 // Params.WGPublishedPort
	WGAlsoPort      uint16 // Params.WGAlsoPort

	// WhoisSocket, WhoisGroup and WhoisUID are the fields of Params with the same names.
	WhoisSocket string
	// DoorSocket and DoorServices lead to the https door of this computer (door.go).
	DoorSocket, DoorServices string
	// EntranceSocket and EntranceGroup are for the entrance of this computer (entrance.go).
	EntranceSocket, EntranceGroup string
	WhoisGroup                    string
	WhoisUID                      int

	// NoEndpoints: declare no UDP address (see Params.NoEndpoints).
	NoEndpoints bool
	PortMapping bool // Params.PortMapping

	Keypair      *crypto.Keypair
	IdentityPath string

	// Membership says whose signed device list the node obeys (membership.go).
	Membership MembershipParams

	// Control is the control plane client, and NodeID the identifier it assigned.
	// Nil and empty when registration failed: the node then runs on whatever it has
	// stored, or at default deny.
	Control *control.Client
	NodeID  string

	// Registration is the control plane's answer, which carries the overlay
	// addresses. Nil when registration failed and the node runs standalone.
	Registration *control.RegisterResponse

	Netfilter *acl.NetstackFilter
	Bridge    *bridge.NetstackBridge

	// Netmaps is where the heartbeat loop finds the manager once it exists.
	Netmaps *netmapHolder

	// Pin is the node's own restriction of its paths (transportpin.go); nil means none.
	Pin *transportPin

	// OnNames, when set, is given the names of every netmap the node applies (see NamesSink).
	OnNames NamesSink

	// AWGListen is SOVEREIGN_AWG_LISTEN: the UDP port of the gateway's AmneziaWG device
	// (ADR 0036). Empty keeps the method off.
	AWGListen string

	// VLESSSocksListen, VLESSSocksAddr and XrayConfig are the operator's settings for the
	// VLESS + REALITY terminator (ADR 0036, vless.go). Empty keeps the method off.
	VLESSSocksListen string
	VLESSSocksAddr   string
	// VLESSListen and VLESSAcceptProxy move the socket Xray binds (vless_listen.go).
	VLESSListen      string
	VLESSAcceptProxy bool
	XrayConfig       string

	// ExitDNS is the resolver that answers exit clients' DNS. The zero value means the host's own.
	ExitDNS netip.AddrPort

	// AWGParams is the fallback AmneziaWG parameter set, used when the netmap carries none. Nil: none.
	AWGParams *dataplane.AWGParams

	// MeshDNS is whether the node answers mesh names for profile devices.
	MeshDNS bool
	// LANNetworks are the networks whose things the node may open.
	LANNetworks []netip.Prefix
	// LANWhole is whether it may carry them whole.
	LANWhole LANWhole
	// LANOwn is the computer around the container the node is in.
	LANOwn LANOwn
	// LANWakeSocket is the helper that sees the home network for a node in a container (lanwakehelper.go).
	LANWakeSocket string

	// PostQuantum is which kind of handshake this node accepts from other nodes (postquantum.go).
	PostQuantum PostQuantumMode
	// PostQuantumProfiles: see Params.PostQuantumProfiles.
	PostQuantumProfiles bool

	// ExternalTUN is a device the host app made (Android); see Params.ExternalTUN.
	ExternalTUN tun.Device

	// ExitEnabled is the operator's consent to be an exit (-enable-exit): without it the
	// node never dials the internet for a client, whatever the netmap says (ADR 0032).
	ExitEnabled bool
}

// exitResolver is the resolver exit clients' DNS goes to: the one the operator named, otherwise the
// host's own.
func (o dataplaneOptions) exitResolver() (netip.AddrPort, bool) {
	if o.ExitDNS.IsValid() {
		return o.ExitDNS, true
	}
	return dataplane.SystemResolver()
}

// overlayPrefixBits is the prefix length of the mesh IPv4 range. The address is
// configured with it rather than as a /32 so a kernel TUN interface gets a route
// covering the other nodes.
const (
	overlayPrefixBits   = 10
	overlayV6PrefixBits = 48
)

// stalenessCheckInterval is how often the node re-examines the age of the document it
// is running on. It is unrelated to the heartbeat, because the case it exists for is
// the one where no heartbeat comes back.
const stalenessCheckInterval = 10 * time.Second

// startDataplane brings the WireGuard data plane up and puts the node on its netmap.
//
// It returns a no-op closer when the mode is off, which is the default: a node started
// without -dataplane runs exactly the code it ran before this package existed.
//
// The order matters. The enforcement filter is installed with the device, before a
// single packet can cross it, and pkg/acl with no policy loaded drops everything: a
// node that never obtains a netmap moves nothing rather than falling back to something
// permissive.
func startDataplane(ctx context.Context, opts dataplaneOptions) (func(), error) {
	mode, err := dataplane.ParseMode(opts.Mode)
	if err != nil {
		return nil, err
	}
	if mode == dataplane.ModeOff {
		return func() {}, nil
	}

	var spike *dataplane.SpikeConfig
	if opts.SpikeConfig != "" {
		spike, err = dataplane.LoadSpikeConfig(opts.SpikeConfig)
		if err != nil {
			return nil, err
		}
	} else {
		spike = &dataplane.SpikeConfig{}
	}

	netmapPath := netmapPathFor(opts.IdentityPath)

	// The stored document is read before anything is built, because the device's
	// addresses, MTU and listen port come out of a netmap and a node restarted with
	// the control plane down has only this one.
	stored, storedErr := readPersistedNetmap(netmapPath)
	if storedErr != nil && !os.IsNotExist(storedErr) {
		log.Printf("[SOVEREIGN-NODE] Stored netmap at %s could not be read: %v", netmapPath, storedErr)
	}

	var fetched *control.NetmapResponse
	if opts.Control != nil && opts.NodeID != "" {
		fetchCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		fetched, err = opts.Control.Netmap(fetchCtx, opts.NodeID, 0)
		cancel()
		if err != nil {
			log.Printf("[SOVEREIGN-NODE] Initial netmap fetch failed: %v", err)
			fetched = nil
			if errors.Is(err, control.ErrExcluded) {
				forgetStoredNetmap(netmapPath)
				stored = nil
			}
		}
	}

	self := selfFrom(fetched, stored)

	addrs, err := overlayAddresses(opts, spike, self)
	if err != nil {
		if errors.Is(err, dataplane.ErrNoAddresses) {
			// No registration, no stored netmap and no spike document: the node has
			// no overlay address, so it could not receive anything even if it built a
			// device. Default deny is exactly this state, and it is not a reason to
			// exit: the SOCKS5 and HTTP proxies keep running, overlay destinations
			// are rejected as bogons because no overlay dialer is attached, and
			// nothing crosses.
			log.Printf("[SOVEREIGN-NODE] No overlay address from the control plane and no stored netmap: the data plane stays down and the node is at default deny")
			return func() {}, nil
		}
		return nil, err
	}

	cfg := dataplane.Config{
		Mode:        mode,
		PrivateKey:  opts.Keypair.PrivateKey,
		Addresses:   addrs,
		ExternalTUN: opts.ExternalTUN,
		ListenPort:  listenPortFor(opts.WGListenPort, spike, self),
		MTU:         overlayMTU(spike, self),
		// Unconditional. There is no configuration that turns this off: the filter is
		// where the compiled policy meets the packets, and a node that carries traffic
		// it has not been given a policy for is the failure this whole package exists
		// to prevent.
		Filter:  dataplane.NewACLFilter(opts.Netfilter),
		Verbose: true,
		Logf:    log.Printf,
	}
	activeDoc := fetched
	if activeDoc == nil && stored != nil && stored.Netmap != nil {
		if stored.fresh(time.Now()) {
			activeDoc = stored.Netmap
		}
	}
	allowed, relays, err := documentTransports(activeDoc)
	if err != nil {
		return nil, err
	}
	trCfg := transport.Config{PrivateKey: opts.Keypair.PrivateKey, SelfKey: opts.Keypair.PublicKey, Relays: relays, AnyPort: opts.AnyWGPort && opts.WGListenPort == 0, Logf: log.Printf}
	if opts.Control != nil {
		trCfg.TLSConfig = opts.Control.TransportTLSConfig()
	}
	if activeDoc != nil || len(spike.Peers) == 0 {
		cfg.TransportMux = transport.NewMux(trCfg, allowed)
	}

	dev, err := dataplane.New(cfg)
	if err != nil {
		return nil, err
	}
	// A start that fails is tried again in the same process: it must leave no port and no device behind.
	undo := []func(){func() { _ = dev.Close() }}
	started := false
	defer func() {
		for i := len(undo) - 1; !started && i >= 0; i-- {
			undo[i]()
		}
	}()

	log.Printf("[SOVEREIGN-NODE] Data plane up in %s mode on %v (wireguard public key %s, udp port %d, mtu %d, enforcement on)",
		dev.Mode(), dev.Addresses(), hex.EncodeToString(opts.Keypair.PublicKey[:]), cfg.ListenPort, cfg.MTU)

	manager := newNetmapManager(
		opts.Control, dev, opts.Netfilter, opts.IdentityPath,
		cfg.ListenPort, opts.StunServer,
		opts.Keypair.PublicKey, nil,
	)
	if manager.membership, err = newMembershipGuard(opts.Membership, opts.IdentityPath, hex.EncodeToString(opts.Keypair.PublicKey[:])); err != nil {
		return nil, err
	}
	manager.pin = opts.Pin
	manager.noEndpoints = opts.NoEndpoints
	manager.publicEndpoint, manager.publishedPort = opts.PublicEndpoint, opts.WGPublishedPort
	manager.postQuantum, manager.pqProfiles = opts.PostQuantum, opts.PostQuantumProfiles
	if opts.ExitEnabled {
		dns, ok := opts.exitResolver()
		manager.SetExit(true, dns)
		if ok {
			log.Printf("[SOVEREIGN-NODE] Exit enabled: clients the netmap names leave from this host; their DNS goes to %s", dns)
		} else {
			log.Printf("[SOVEREIGN-NODE] Exit enabled, but no resolver found for clients' DNS (set SOVEREIGN_EXIT_DNS)")
		}
	}

	awgPort, err := awgListenPort(opts.AWGListen)
	if err != nil {
		return nil, err
	}
	manager.SetAWG(awgPort, opts.AWGParams)
	if err := manager.SetVLESSListen(opts.VLESSListen, opts.VLESSAcceptProxy); err != nil {
		return nil, err
	}
	stopVLESS, err := startVLESS(manager, opts.VLESSSocksListen, opts.VLESSSocksAddr, opts.XrayConfig)
	if err != nil {
		return nil, fmt.Errorf("starting the VLESS device SOCKS5: %w", err)
	}
	undo = append(undo, stopVLESS)

	meshUp, _ := opts.exitResolver()
	manager.SetMeshDNS(opts.MeshDNS, meshUp)
	manager.SetNamesSink(opts.OnNames)
	if err := manager.UseDoor(opts.DoorSocket, opts.DoorServices, opts.LANOwn.Programs); err != nil {
		// Its pages stay closed. The mesh goes on.
		log.Printf("[SOVEREIGN-NODE] Door: %v", err)
	}
	if err := manager.UseEntrance(opts.EntranceSocket, opts.EntranceGroup, opts.DoorSocket != ""); err != nil {
		log.Printf("[SOVEREIGN-NODE] Entrance: %v", err)
	}
	undo = append(undo, manager.entrance.close)
	if !opts.MeshDNS {
		log.Printf("[SOVEREIGN-NODE] Mesh names for profile devices are off (SOVEREIGN_MESH_DNS)")
	}

	echoPort := opts.EchoPort
	if echoPort == 0 {
		echoPort = spike.EchoPort
	}
	if opts.Control != nil && opts.ExternalTUN == nil {
		watch, err := newDecoyWatch(dev, opts.Control, echoPort)
		if err != nil {
			dev.Close()
			return nil, err
		}
		manager.decoys = watch
		if opts.MeshDNS {
			manager.filter = newNameFilter(filepath.Join(filepath.Dir(netmapPath), nameListDir), opts.Control.NameList)
			manager.split = newSplitDNS()
		}
	}

	if opts.ExternalTUN == nil {
		manager.lan = newLANShares(opts.LANNetworks, dev.LocalAddr(), dev.Listen, manager.lanAdmits)
		if manager.lan != nil {
			manager.lan.around = opts.LANOwn
			dev.SetHomePings(manager.lan.offers)
			if err := dataplane.CanPing(); err != nil {
				log.Printf("[LAN] the system does not let this node ping what is in the home network, so a ping from outside gets no answer there (on Linux: net.ipv4.ping_group_range): %v", err)
			}
			if canWakeLAN() {
				manager.lan.waker = newLANWaker(filepath.Dir(netmapPath))
				if opts.LANWakeSocket != "" {
					manager.lan.waker.useHelper(opts.LANWakeSocket)
				}
			}
		}
		undo = append(undo, manager.lan.close)
		manager.carrier = newLANCarrier(opts.LANNetworks, opts.LANWhole, opts.LANOwn)
	}

	if opts.PortMapping && manager.wantsRouterPort() {
		manager.router = newRouterPort(manager.behindRouter)
	}

	pskManager := pskepoch.NewManager(dev, opts.Keypair, pskepoch.DefaultRotationInterval)
	manager.SetPSKManager(pskManager)

	if fetched != nil {
		// The document is new, what a stand-in took away is not in it.
		if err := manager.resumeStandIn(stored); err != nil {
			log.Printf("[SOVEREIGN-NODE] What a stand-in took away is not known any more: %v", err)
		}
	}
	switch {
	case fetched != nil:
		if applyErr := manager.Apply(fetched, time.Now()); applyErr != nil {
			return nil, fmt.Errorf("applying the initial netmap: %w", applyErr)
		}
		manager.whois.confirm()
	default:
		loaded, loadErr := manager.LoadPersisted(time.Now())
		if loadErr != nil {
			log.Printf("[SOVEREIGN-NODE] Stored netmap could not be applied: %v", loadErr)
		}
		if !loaded {
			log.Printf("[SOVEREIGN-NODE] No netmap: the node is at default deny and carries no peer")
		} else {
			log.Printf("[SOVEREIGN-NODE] Running fail-static on the stored netmap until the control plane answers")
		}
	}

	// The spike peer document still overrides the peer set, for the two-container lab
	// that has no control plane at all. It is never combined with a netmap: a document
	// from the control plane is the authority whenever there is one.
	if fetched == nil && len(spike.Peers) > 0 {
		if err := dev.SetPeers(opts.PostQuantum.apply(spike.Peers)); err != nil {
			return nil, err
		}
		if spike.Policy != nil {
			opts.Netfilter.UpdatePolicy(spike.Policy)
		}
		log.Printf("[SOVEREIGN-NODE] Spike peer document applied: %d peer(s), policy %s",
			len(spike.Peers), policyNote(spike.Policy))
	}

	manager.prober = newPeerProber(dev)
	if opts.Netmaps != nil {
		// The heartbeat reads the manager from here on, so nothing in it is set later.
		opts.Netmaps.set(manager)
	}

	opts.Bridge.SetOverlayDialer(dev)

	var echo *dataplane.EchoResponder
	if echoPort != 0 {
		echo, err = dataplane.ListenEcho(dev, echoPort, log.Printf)
		if err != nil {
			return nil, err
		}
		log.Printf("[SOVEREIGN-NODE] Overlay echo listening on %s", echo.Addr())
	}

	started = true

	loopCtx, stopLoops := context.WithCancel(ctx)
	if small := smallQueues(); small != "" {
		log.Printf("[SOVEREIGN-NODE] %s", small)
	}
	if own := manager.port(); opts.WGAlsoPort != 0 && opts.WGAlsoPort != own {
		if err := serveAlsoPort(loopCtx, opts.WGAlsoPort, own); err != nil {
			log.Printf("[SOVEREIGN-NODE] UDP port %d is not taken as a second WireGuard port: %v", opts.WGAlsoPort, err)
		} else {
			log.Printf("[SOVEREIGN-NODE] WireGuard packets are taken on UDP port %d too", opts.WGAlsoPort)
		}
	}
	if opts.WhoisSocket != "" {
		// A service that cannot ask refuses everybody. The mesh itself goes on.
		go untilOpen(loopCtx, socketRetry, "Telling local services who is calling on "+opts.WhoisSocket, func() error {
			return serveWhois(loopCtx, manager.whois, opts.WhoisSocket, opts.WhoisGroup, opts.WhoisUID)
		})
	}
	routerClosed := make(chan struct{})
	go func() { defer close(routerClosed); manager.router.run(loopCtx) }()
	go manager.WatchStaleness(loopCtx, stalenessCheckInterval)
	go manager.watchNetwork(loopCtx, opts.Control)
	go dev.WatchAuthenticatedPaths(loopCtx, 200*time.Millisecond)
	go reportDrops(loopCtx, dev, dropReportInterval)
	if manager.decoys != nil {
		go manager.decoys.run(loopCtx)
	}
	if manager.filter != nil {
		go manager.filter.run(loopCtx)
		go manager.split.run(loopCtx)
	}
	go manager.lan.run(loopCtx)
	// Round trips to the profile devices this gateway serves, and the console's connection
	// test (ADR 0042). Both ping through the netstack; neither runs for a node with no
	// profile device.
	prober := manager.prober
	go prober.Run(loopCtx, manager.probeTargets, probeInterval)
	if opts.Control != nil {
		go probePollLoop(loopCtx, opts.Control, prober, manager.probeTargets, 15*time.Second)
	}
	if spike.ProbeTarget != "" {
		go probeLoop(loopCtx, dev, spike)
	}

	// Start the DERP fallback manager now that loopCtx is available. It is a
	// no-op until the first netmap populates relay URLs.
	pskManager.Start(loopCtx)

	return func() {
		stopLoops()
		manager.entrance.close()
		stopVLESS()
		pskManager.Stop()
		if echo != nil {
			_ = echo.Close()
		}
		<-routerClosed // it takes at most routerGoodbye
		opts.Bridge.SetOverlayDialer(nil)
		stats := dev.Stats()
		log.Printf("[SOVEREIGN-NODE] Data plane stopping (dropped: outbound %d, inbound %d, malformed %d)",
			stats.OutboundDropped, stats.InboundDropped, stats.MalformedDropped)
		_ = dev.Close()
	}, nil
}

// selfFrom prefers the document just fetched over the stored one.
func selfFrom(fetched *control.NetmapResponse, stored *persistedNetmap) control.NetmapSelf {
	if fetched != nil {
		return fetched.Self
	}
	if stored != nil && stored.Netmap != nil {
		return stored.Netmap.Self
	}
	return control.NetmapSelf{}
}

func listenPortFor(operator uint16, spike *dataplane.SpikeConfig, self control.NetmapSelf) uint16 {
	if operator != 0 {
		return operator
	}
	return listenPort(spike, self)
}

func listenPort(spike *dataplane.SpikeConfig, self control.NetmapSelf) uint16 {
	if self.ListenPort != 0 {
		return self.ListenPort
	}
	if spike.ListenPort != 0 {
		return spike.ListenPort
	}
	return dataplane.DefaultListenPort
}

// overlayMTU is a configured constant end to end: the control plane sends the same
// value to every node. There is no path MTU discovery, which is recorded in ADR 0020.
func overlayMTU(spike *dataplane.SpikeConfig, self control.NetmapSelf) int {
	if self.MTU != 0 {
		return self.MTU
	}
	return spike.MTU
}

// overlayAddresses prefers the netmap, then what registration assigned, then the spike
// document. A node with none of the three cannot receive anything and says so.
func overlayAddresses(opts dataplaneOptions, spike *dataplane.SpikeConfig, self control.NetmapSelf) ([]netip.Prefix, error) {
	type assignedAddr struct {
		addr string
		bits int
	}

	var assigned []assignedAddr
	switch {
	case self.OverlayIPv4 != "" || self.OverlayIPv6 != "":
		assigned = []assignedAddr{
			{self.OverlayIPv4, overlayPrefixBits},
			{self.OverlayIPv6, overlayV6PrefixBits},
		}
	case opts.Registration != nil:
		assigned = []assignedAddr{
			{opts.Registration.OverlayIPv4, overlayPrefixBits},
			{opts.Registration.OverlayIPv6, overlayV6PrefixBits},
		}
	}

	var out []netip.Prefix
	for _, pair := range assigned {
		if pair.addr == "" {
			continue
		}
		a, err := netip.ParseAddr(pair.addr)
		if err != nil {
			return nil, fmt.Errorf("overlay address %q is not an IP: %w", pair.addr, err)
		}
		out = append(out, netip.PrefixFrom(a, pair.bits))
	}

	if len(out) > 0 {
		return out, nil
	}
	if len(spike.Addresses) > 0 {
		return spike.Addresses, nil
	}
	return nil, dataplane.ErrNoAddresses
}

// dropReportInterval is how often the enforcement counters are examined. Only a
// change is reported, so a node carrying permitted traffic says nothing.
const dropReportInterval = 15 * time.Second

// reportDrops makes enforcement visible while the node runs.
//
// A dropped packet is silent by design: the sender sees a timeout and there is no
// reset, because telling a peer that a rule stopped it is telling it the rule exists.
// The counters are the only evidence the operator has that a filter acted rather than
// a network failing, and until now they were printed once, at shutdown.
func reportDrops(ctx context.Context, dev *dataplane.Device, interval time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	var previous dataplane.FilterStats

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			current := dev.Stats()
			if current == previous {
				continue
			}
			log.Printf("[SOVEREIGN-NODE] Data plane drops since start: outbound %d (+%d), inbound %d (+%d), malformed %d (+%d), forward-dropped %d (+%d); forwarded %d (+%d); egress-dropped %d (+%d), egressed %d (+%d)",
				current.OutboundDropped, current.OutboundDropped-previous.OutboundDropped,
				current.InboundDropped, current.InboundDropped-previous.InboundDropped,
				current.MalformedDropped, current.MalformedDropped-previous.MalformedDropped,
				current.ForwardDropped, current.ForwardDropped-previous.ForwardDropped,
				current.Forwarded, current.Forwarded-previous.Forwarded,
				current.EgressDropped, current.EgressDropped-previous.EgressDropped,
				current.Egressed, current.Egressed-previous.Egressed)
			previous = current
		}
	}
}

// probeLoop reports a measured round trip through the tunnel. A failed probe is
// logged as a failure and not as a number: an unreachable peer has no latency.
func probeLoop(ctx context.Context, dev *dataplane.Device, spike *dataplane.SpikeConfig) {
	target, err := netip.ParseAddr(spike.ProbeTarget)
	if err != nil {
		log.Printf("[SOVEREIGN-NODE] Data plane probe target %q is not an address: %v", spike.ProbeTarget, err)
		return
	}

	interval := time.Duration(spike.ProbeIntervalSeconds) * time.Second
	if interval <= 0 {
		interval = 10 * time.Second
	}

	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			probeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
			rtt, err := dev.Ping(probeCtx, target)
			cancel()
			if err != nil {
				log.Printf("[SOVEREIGN-NODE] Data plane probe to %s failed: %v", target, err)
				continue
			}
			log.Printf("[SOVEREIGN-NODE] Data plane probe to %s: rtt %.3f ms", target, float64(rtt.Microseconds())/1000)
		}
	}
}
