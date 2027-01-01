package meshnode

import (
	"cmp"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"maps"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/crypto/pskepoch"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
	"github.com/sovereign/proxy/v4/pkg/derp"
	"github.com/sovereign/proxy/v4/pkg/dns"
	"github.com/sovereign/proxy/v4/pkg/nat"
	"github.com/sovereign/proxy/v4/pkg/transport"
)

// The node's side of the netmap.
//
// Three rules decide everything here:
//
//  1. **Default deny before the first netmap.** The enforcement filter is installed
//     when the device comes up, and pkg/acl with no policy loaded drops every packet.
//     A node that cannot reach the control plane and has no usable stored document
//     moves nothing.
//  2. **The document is applied whole or not at all.** It is converted and validated
//     before the device is touched, so a malformed peer leaves the previous peer set
//     in place rather than tearing the overlay down halfway through.
//  3. **Fail-static, then fail-closed.** With the control plane unreachable the node
//     keeps what it has until the document's age passes max_staleness_seconds, and
//     then removes every peer. Revocations are applied the moment they are seen,
//     whatever else is happening. A node told that it is itself out of the mesh
//     removes every peer at once.

// netmapFileName is the persisted document, kept next to the identity key.
const netmapFileName = "netmap.json"

// persistedNetmap is what lands on disk. The fetch time is recorded because a
// control plane that never sets generated_at_unix would otherwise leave the node
// with no way to age the document at all.
type persistedNetmap struct {
	FetchedAtUnix int64                   `json:"fetched_at_unix"`
	Netmap        *control.NetmapResponse `json:"netmap"`
	// ConfirmedAtUnix is when the control plane last said that this is still the current document. Without it a
	// network where nothing changes for a day would be thrown away at a restart.
	ConfirmedAtUnix int64 `json:"confirmed_at_unix,omitempty"`
	// KnownAtUnix is the latest time this node knew while the document was in force (passend.go).
	KnownAtUnix int64 `json:"known_at_unix,omitempty"`
	// Revoked are the keys withdrawn since the document came, with the version that withdrew them.
	Revoked map[string]uint64 `json:"revoked,omitempty"`
	// Later is the newest document of the control plane that came while a stand-in stood in: it narrows Netmap until then,
	// and takes its place afterwards (standin.go).
	Later *control.NetmapResponse `json:"later,omitempty"`
	// vouched is when the control plane last said the same through a stand-in. It is kept in the notes.
	vouched time.Time
}

// trueAt is the last time the document is known to have been true.
func (p *persistedNetmap) trueAt(now time.Time) time.Time {
	return latest(p.toldAt(now), earliest(p.vouched, now))
}

// toldAt is the last time the control plane itself said so. A clock that was ahead when it was stored would keep
// it fresh until that time comes round again, so no time counts that has not come yet.
//
// A confirmation further ahead than the bound was made under a wrong clock and says nothing. A smaller lead counts: a
// machine without a hardware clock starts a little in the past.
func (p *persistedNetmap) toldAt(now time.Time) time.Time {
	at := documentTime(p.Netmap, earliest(time.Unix(p.FetchedAtUnix, 0), now))
	confirmed := time.Unix(p.ConfirmedAtUnix, 0)
	if confirmed.Sub(now) > p.bound() {
		return at
	}
	return latest(at, earliest(confirmed, now))
}

func (p *persistedNetmap) bound() time.Duration {
	return time.Duration(p.Netmap.MaxStalenessSeconds) * time.Second
}

// fresh reports whether the document is still inside its staleness bound.
func (p *persistedNetmap) fresh(now time.Time) bool {
	return p.bound() <= 0 || now.Sub(p.trueAt(now)) < p.bound()
}

// netmapManager owns the peer set and the policy the filter enforces.
type netmapManager struct {
	client *control.Client
	dev    *dataplane.Device
	// setPeers is dev.SetPeers. A field so a test can make the data plane refuse a
	// change and check the manager neither believes it happened nor stops trying.
	setPeers func([]dataplane.Peer) error
	// postQuantum settles which kind of handshake each peer gets (postquantum.go). Set once,
	// before the first document; the zero value follows the document.
	postQuantum PostQuantumMode
	// pqProfiles: the operator vouches for the profile devices (Params.PostQuantumProfiles).
	pqProfiles bool
	// setForwarding is dev.SetForwarding, a field for the same reason as setPeers.
	setForwarding func(*dataplane.ForwardTable)
	// setEgress is dev.SetEgress (ADR 0032), a field for the same reason.
	setEgress func(*dataplane.EgressTable, netip.AddrPort) error
	// exitEnabled is the operator's consent to dial the internet for clients; exitDNS the
	// resolver that answers their DNS. Set once, before the first document.
	exitEnabled bool
	exitDNS     netip.AddrPort
	// setMeshDNS is dev.SetMeshDNS (ADR 0034), a field for the same reason. names holds
	// the mesh names of the last document; meshDNSEnabled is SOVEREIGN_MESH_DNS and
	// meshDNSUpstream the resolver for every other name. Guarded by applyMu.
	setMeshDNS      func(*dataplane.MeshDNS) error
	namesSink       NamesSink
	names           *dns.Server
	meshDNSEnabled  bool
	meshDNSUpstream netip.AddrPort
	// profileFilters holds one filter per profile device this gateway serves, keyed by
	// node id, so a device's conntrack survives a new document. Guarded by applyMu.
	profileFilters map[string]*acl.NetstackFilter
	// awg is the AmneziaWG device's state (awg.go). Guarded by applyMu.
	awg awgState
	// vless is the VLESS + REALITY terminator's state (vless.go). Guarded by applyMu.
	vless     vlessState
	netfilter *acl.NetstackFilter
	path      string

	// prober pings the profile devices this gateway serves (peerprobe.go); nil when the
	// data plane has no netstack to ping through. Set once, before the first heartbeat
	// report reads it.
	prober *peerProber

	// decoys holds the decoys of this node (decoys.go); nil without a control plane or on a phone. Set once, before
	// the first document.
	decoys *decoyWatch
	// lan opens the things of this node's own network (lanshare.go); nil without a network to offer. Set once, before
	// the first document.
	lan *lanShares

	// carrier is what this machine consented to for whole networks (lannetwork.go), nil for nothing. Set once, as lan.
	carrier *lanCarrier
	// setLAN is dev.SetLAN, a field so that a test can stand in for the device.
	setLAN func(*dataplane.LANTable) error
	// setServices is dev.SetServices, for the same reason.
	setServices func(*dataplane.ServiceTable)
	// door is the https door of this computer (door.go), nil without one. judgePages closes what may no longer be open.
	door *doorway
	// entrances are the devices from which nobody opens a page here without a link (door.go). Guarded by applyMu.
	entrances []netip.Addr
	// entrance takes visitors from the internet on this computer (entrance.go), nil without one. Set once, as door.
	entrance *gate
	// filter holds what the names outside the mesh meet here (namefilter.go), nil on a node that cannot filter. Set once,
	// as lan.
	filter     *nameFilter
	split      *splitDNS
	judgePages func()
	lanSaid    string

	// listenPort is the local WireGuard port, reported as part of this node's
	// candidate endpoints.
	listenPort uint16

	// stunServer, when set, is asked for this node's reflexive address.
	stunServer string

	// noEndpoints: the node declares no UDP address (Params.NoEndpoints).
	noEndpoints bool
	// publicEndpoint is Params.PublicEndpoint.
	publicEndpoint netip.AddrPort
	// publishedPort is Params.WGPublishedPort.
	publishedPort uint16
	// router keeps a port of the home router open; nil when it is not to be asked.
	router *routerPort

	// fallback, when non-nil, is the DERP relay fallback manager. It is updated
	// with fresh relay URLs every time a netmap is applied.
	fallback *derp.FallbackManager
	mux      *transport.Mux

	// membership checks every document against the owner's signed device list; nil when the node obeys none.
	membership *membershipGuard

	// standIn is what this node knows of the server that may stand in for the control plane (standin.go). Guarded by
	// applyMu. self is this node's own key, in hexadecimal.
	standIn standInState
	self    string

	// pin is the node's own restriction of the peers' paths (transportpin.go); nil means none.
	pin *transportPin

	// psk, when non-nil, rotates each peer's pre-shared key (classical; see pkg/crypto/pskepoch).
	psk *pskepoch.Manager

	// whois is what the services on this computer are told about the devices calling them (whois.go).
	whois *whoisState

	// applyMu serialises every change to the data plane's peer set (a document, a
	// revocation, fail-closed), so a removal and a fresh document never interleave
	// and each one's view of the state it acts on is the state it leaves.
	applyMu sync.Mutex

	mu sync.Mutex
	// version is the version of the document currently applied. Zero means none has
	// been applied and the node is at default deny.
	version           uint64
	peers             []control.NetmapPeer
	transportDocument *control.NetmapResponse
	// confirmedAt is the last moment the control plane was known to be reachable:
	// the document's generated_at when it was applied, and then every heartbeat it
	// answers.
	//
	// Staleness is measured against this rather than against the document's own age.
	// The bound exists for a control plane that has gone away, and a fleet where
	// nothing changes for a day is not one: a document that is old because nothing
	// happened is still current.
	confirmedAt time.Time
	// confirmedAsleep is how long this computer had slept in all at confirmedAt, and asleep says how long it has by now.
	// Go's clock leaves that out: a laptop that slept for a week would take its week-old document for current.
	confirmedAsleep time.Duration
	asleep          func() time.Duration
	// overdueSince is when the document was first found past its bound because of time asleep. See wakingGrace.
	overdueSince time.Time
	// maxStaleness is the bound the applied document carries, in seconds. Zero means
	// the control plane set none and the node never fails closed on age.
	maxStaleness int64
	// failClosed records that staleness has already emptied the peer set, so the
	// node says so once rather than on every tick. It is set only once the data
	// plane has actually dropped the peers: a refused removal is retried next tick.
	failClosed bool
	// revocationPending records that a revocation reached the node but the data
	// plane refused to drop the peer. Every heartbeat carries the revoked keys again,
	// and while this is set they are re-applied even though none is new.
	revocationPending bool
	// revoked maps a revoked key to the netmap version the control plane held when
	// the node learned of it. A document at that version or later that no longer
	// lists the key has withdrawn the revocation, as lifting a quarantine does; an
	// older document says nothing about it.
	revoked map[string]uint64

	// stored is what belongs on disk, nil when nothing does. unsaved: the last write failed, so an older one may be
	// there, and every heartbeat tries again. Guarded by applyMu.
	stored  *persistedNetmap
	unsaved bool

	// passes tells the time for the document in force, and ended is how many of its ends had come when it was last applied
	// (passend.go). Guarded by applyMu. wall is time.Now, but in a test.
	passes passClock
	ended  int
	wall   func() time.Time
}

// netmapHolder lets the heartbeat loop reach a manager that is constructed after it.
//
// The loop starts as soon as registration succeeds and the data plane comes up after,
// because it needs the overlay addresses that registration returned. Both touch the
// manager, so the handover is guarded rather than assumed.
type netmapHolder struct {
	mu    sync.RWMutex
	m     *netmapManager
	homes heldHomes
}

func (h *netmapHolder) set(m *netmapManager) {
	h.mu.Lock()
	h.m = m
	h.mu.Unlock()
}

// heldVersion is the version of the document the node has applied, and whether it applies any.
func (h *netmapHolder) heldVersion() (uint64, bool) {
	m := h.get()
	if m == nil {
		return 0, false
	}
	return m.Version(), true
}

// policyEpoch is the epoch of the policy that came with the applied document, and whether the node applies any. Where it
// does, the document is the only source of the policy: a second one, asked for beside it, could put an older policy
// back over a newer one.
func (h *netmapHolder) policyEpoch() (uint64, bool) {
	m := h.get()
	if m == nil {
		return 0, false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.transportDocument == nil || m.transportDocument.ACL == nil {
		return 0, true
	}
	return m.transportDocument.ACL.Epoch, true
}

// exclude tells the data plane that the control plane has put this node out of the mesh.
func (h *netmapHolder) exclude() {
	if m := h.get(); m != nil {
		m.Exclude()
	}
}

func (h *netmapHolder) get() *netmapManager {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return h.m
}

// endpoints reports this node's candidate addresses, or nothing when there is no data
// plane to report a port for.
func (h *netmapHolder) endpoints() []control.EndpointDesc {
	m := h.get()
	if m == nil {
		return nil
	}
	return m.Endpoints()
}

// onHeartbeat reacts to one heartbeat response: revocations first, then a fetch if
// the control plane holds a newer version.
func (h *netmapHolder) onHeartbeat(ctx context.Context, nodeID string, resp *control.HeartbeatResponse) {
	m := h.get()
	if m == nil || resp == nil {
		return
	}

	if len(resp.RevokedKeys) > 0 {
		m.ApplyRevocations(resp.RevokedKeys, resp.NetmapVersion)
	}

	// A heartbeat that came back is proof the control plane is reachable, whatever it
	// had to say. Without this the staleness bound would fire on a healthy fleet that
	// simply had no changes for a day.
	m.Confirm(time.Now())

	// A node that failed closed asks again even though the version has not moved: the
	// control plane is serving the same document, and it is the one that brings the
	// peers back.
	recovering := m.FailedClosed()

	held := m.Version()
	if !recovering && resp.NetmapVersion == held {
		m.whois.confirm()
		m.StillCurrent(time.Now())
		return
	}

	// Any other version, not only a higher one: a control plane restored from a backup counts from a lower number, and
	// its document is still the one that says who is in the mesh. Older ones that announce no version send 0.
	if recovering || resp.NetmapVersion != 0 {
		if recovering || resp.NetmapVersion < held {
			held = 0
		}

		fetchCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		err := m.fetchAt(fetchCtx, nodeID, held)
		cancel()
		if err != nil {
			log.Printf("[SOVEREIGN-NODE] Netmap fetch failed: %v (keeping version %d)", err, m.Version())
		} else if recovering {
			log.Printf("[SOVEREIGN-NODE] The control plane is answering again: peers restored")
		}
	}
}

// takeOver puts a data plane that started on the stored document on the control plane's current one, after a registration
// that came late. An error means that the node must start over: something it was built with is another now, or not known.
// Nothing has been changed then, except where the document itself could not be applied.
func (h *netmapHolder) takeOver(ctx context.Context, nodeID string, reg *control.RegisterResponse) error {
	m := h.get()
	// Without a document in force there is no session to keep.
	if m == nil || m.Version() == 0 || m.FailedClosed() {
		return errors.New("the node runs on no stored netmap")
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	netmap, err := m.client.Netmap(ctx, nodeID, 0)
	if err != nil {
		return err
	}
	m.mu.Lock()
	built := m.transportDocument.Self
	m.mu.Unlock()
	if err := sameDevice(built, netmap.Self, reg); err != nil {
		return err
	}
	if err := m.Apply(netmap, time.Now()); err != nil {
		return err
	}
	m.whois.confirm()
	return nil
}

// sameDevice compares what startDataplane builds the device from and Apply cannot change: the overlay addresses, the MTU
// and the WireGuard port. The registration must name the same addresses.
func sameDevice(built, now control.NetmapSelf, reg *control.RegisterResponse) error {
	same := func(a, b string) bool {
		if a == b {
			return true
		}
		x, errX := netip.ParseAddr(a)
		y, errY := netip.ParseAddr(b)
		return errX == nil && errY == nil && x == y
	}
	switch {
	case now.OverlayIPv4 == "":
		return errors.New("the control plane names no overlay address")
	case !same(built.OverlayIPv4, now.OverlayIPv4), !same(built.OverlayIPv6, now.OverlayIPv6):
		return fmt.Errorf("the overlay address is %s %s now, and was %s %s", now.OverlayIPv4, now.OverlayIPv6, built.OverlayIPv4, built.OverlayIPv6)
	case !same(reg.OverlayIPv4, now.OverlayIPv4), !same(reg.OverlayIPv6, now.OverlayIPv6):
		return fmt.Errorf("the registration and the netmap name different overlay addresses")
	case built.MTU != now.MTU, built.ListenPort != now.ListenPort:
		return fmt.Errorf("MTU %d and port %d now, and %d and %d before", now.MTU, now.ListenPort, built.MTU, built.ListenPort)
	}
	return nil
}

// netmapPathFor puts the stored document next to the identity key, which is the one
// directory a node is guaranteed to be able to write.
func netmapPathFor(identityPath string) string {
	if identityPath == "" {
		return netmapFileName
	}
	return filepath.Join(filepath.Dir(identityPath), netmapFileName)
}

func newNetmapManager(
	client *control.Client,
	dev *dataplane.Device,
	netfilter *acl.NetstackFilter,
	identityPath string,
	listenPort uint16,
	stunServer string,
	selfPubKey [derp.PubKeySize]byte,
	onRelayPacket derp.PacketHandler,
) *netmapManager {
	var mux *transport.Mux
	var setPeers func([]dataplane.Peer) error
	var setForwarding func(*dataplane.ForwardTable)
	var setEgress func(*dataplane.EgressTable, netip.AddrPort) error
	var setMeshDNS func(*dataplane.MeshDNS) error
	var setLAN func(*dataplane.LANTable) error
	var setServices func(*dataplane.ServiceTable)
	awg := awgState{built: dataplane.AWGBuilt()}
	if dev != nil {
		awg.start, awg.stop = dev.StartAWG, dev.StopAWG
		mux = dev.TransportMux()
		setPeers = dev.SetPeers
		setForwarding = dev.SetForwarding
		setEgress = dev.SetEgress
		setMeshDNS = dev.SetMeshDNS
		setLAN = dev.SetLAN
		setServices = dev.SetServices
	}
	return &netmapManager{
		client:        client,
		dev:           dev,
		setPeers:      setPeers,
		setForwarding: setForwarding,
		setEgress:     setEgress,
		setMeshDNS:    setMeshDNS,
		setLAN:        setLAN,
		setServices:   setServices,
		awg:           awg,
		netfilter:     netfilter,
		path:          netmapPathFor(identityPath),
		listenPort:    listenPort,
		stunServer:    stunServer,
		mux:           mux,
		revoked:       make(map[string]uint64),
		whois:         newWhoisState(),
		self:          hex.EncodeToString(selfPubKey[:]),
	}
}

// SetPSKManager attaches the pre-shared key rotation manager.
func (m *netmapManager) SetPSKManager(psk *pskepoch.Manager) {
	m.mu.Lock()
	m.psk = psk
	m.mu.Unlock()
}

// relayURLsFromNetmap extracts the WebSocket URL for every relay announced in
// the netmap. The list is used by FallbackManager to pick a relay when the
// direct UDP path to a peer is silent.
func relayURLsFromNetmap(netmap *control.NetmapResponse) []string {
	// Relays are carried in the peer list as the DERPRegion field. When the
	// control plane also returns a SyncResponse we will get a direct list; for
	// now we derive URLs from peer annotations.
	seen := make(map[string]bool)
	var urls []string
	for _, p := range netmap.Peers {
		if p.DERPRegion != nil && *p.DERPRegion != "" {
			region := *p.DERPRegion
			u := "wss://" + region + "/ws/v4/relay"
			if !seen[u] {
				seen[u] = true
				urls = append(urls, u)
			}
		}
	}
	return urls
}

// Confirm records that the control plane answered.
func (m *netmapManager) Confirm(now time.Time) {
	m.mu.Lock()
	if now.After(m.confirmedAt) {
		m.confirmedLocked(now)
	}
	m.mu.Unlock()
}

// confirmedLocked is called with mu held.
func (m *netmapManager) confirmedLocked(at time.Time) {
	m.confirmedAt, m.confirmedAsleep, m.overdueSince = at, m.timeAsleep(), time.Time{}
}

func (m *netmapManager) timeAsleep() time.Duration {
	if m.asleep != nil { // a test
		return m.asleep()
	}
	return timeAsleep()
}

// StillCurrent records, for a restart without the control plane, that the applied document is the current one. The file
// is written again only once a small part of the bound has passed: a heartbeat comes every few seconds.
func (m *netmapManager) StillCurrent(now time.Time) {
	m.applyMu.Lock()
	defer m.applyMu.Unlock()
	if m.stored == nil || m.stored.Netmap.MaxStalenessSeconds <= 0 || m.FailedClosed() {
		return
	}
	ahead := m.stored.ConfirmedAtUnix > now.Unix() // the clock was, and has been put right
	if !m.unsaved && !ahead && now.Sub(m.stored.trueAt(now)) < m.stored.bound()/24 {
		return
	}
	next := *m.stored
	next.ConfirmedAtUnix = now.Unix()
	m.persist(next)
}

func earliest(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}

func latest(a, b time.Time) time.Time {
	if a.After(b) {
		return a
	}
	return b
}

// FailedClosed reports whether staleness has emptied the peer set.
//
// It matters on recovery: a node that failed closed still holds the version the
// control plane is serving, so "fetch when the version advances" would never bring its
// peers back. It has to ask for the document again even though the number has not
// moved.
func (m *netmapManager) FailedClosed() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.failClosed
}

// Version reports the version currently applied.
func (m *netmapManager) Version() uint64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.version
}

// Fetch asks the control plane for a document and applies it.
//
// An unchanged answer is not an error and changes nothing. A fetch that fails leaves
// the node on what it already holds: that is the fail-static behaviour, and it is why
// the error is returned rather than acted on.
func (m *netmapManager) Fetch(ctx context.Context, nodeID string) error {
	return m.fetchAt(ctx, nodeID, m.Version())
}

// fetchAt asks for the document as if the node held `held`. Passing 0 forces a full
// answer even when the control plane's version has not moved.
func (m *netmapManager) fetchAt(ctx context.Context, nodeID string, held uint64) error {
	netmap, err := m.client.Netmap(ctx, nodeID, held)
	if err != nil {
		return err
	}
	if !netmap.Unchanged {
		if err := m.Apply(netmap, time.Now()); err != nil {
			return err
		}
	}
	m.whois.confirm()
	return nil
}

// Apply installs a document. The conversion happens before the device is touched.
func (m *netmapManager) Apply(netmap *control.NetmapResponse, fetchedAt time.Time) error {
	if netmap == nil {
		return errors.New("netmap: nil document")
	}
	m.applyMu.Lock()
	defer m.applyMu.Unlock()

	before := m.standIn.notes
	m.hearHome(netmap)
	doc, later := netmap, (*control.NetmapResponse)(nil)
	if m.standInRuns() && m.stored != nil && m.stored.Netmap != netmap {
		doc, later = m.stored.Netmap, netmap
	}
	if err := m.put(doc, later, fetchedAt); err != nil {
		m.standIn.notes = before
		return err
	}
	m.Confirm(documentTime(netmap, fetchedAt))
	if m.standIn.unreadable {
		m.standIn.unreadable, m.standIn.unsaved = false, true
	}
	m.saveStandIn()
	return nil
}

// put brings a document in force, narrowed by a later one if there is one, and stores both. Callers hold applyMu.
func (m *netmapManager) put(received, later *control.NetmapResponse, fetchedAt time.Time) error {
	// From here on there is only the document the owner's list allows, without what has ended. The one that
	// arrived is what is stored, so that a newer list and a later look at the clock can judge it again.
	passes := m.passClockFor(received, later)
	now := m.passTime(passes)
	ended, _ := passes.ended(now)
	netmap := m.judged(passes, now)

	listed := make(map[string]bool, len(netmap.RevokedKeys))
	for _, key := range netmap.RevokedKeys {
		listed[normaliseKey(key)] = true
	}

	m.mu.Lock()
	revoked := make(map[string]uint64, len(m.revoked)+len(listed))
	// A version below the one held means a control plane restored from a backup: the numbers learned before say nothing
	// any more, and its list of revoked keys is the whole list.
	wentBack := netmap.Version < m.version
	for k, learnedAt := range m.revoked {
		// While a stand-in stands in, nothing that was closed is opened.
		if later == nil && (wentBack || netmap.Version >= learnedAt) && !listed[k] {
			continue
		}
		revoked[k] = learnedAt
	}
	m.mu.Unlock()

	for k := range listed {
		if k == "" {
			continue
		}
		if learnedAt, ok := revoked[k]; !ok || learnedAt < netmap.Version {
			revoked[k] = netmap.Version
		}
	}

	if err := m.install(netmap, revoked); err != nil {
		return err
	}
	m.passes, m.ended = passes, ended
	m.judgeLinks(m.passTime(passes))
	at := documentTime(netmap, fetchedAt)

	next := persistedNetmap{FetchedAtUnix: fetchedAt.Unix(), Netmap: received, Revoked: revoked, Later: later}
	if m.stored != nil && m.stored.Netmap == received {
		// The one that was just read from the disk, or the one before with a later one beside it.
		next.ConfirmedAtUnix, next.KnownAtUnix, next.vouched = m.stored.ConfirmedAtUnix, m.stored.KnownAtUnix, m.stored.vouched
		if later != nil {
			next.FetchedAtUnix, next.ConfirmedAtUnix = m.stored.FetchedAtUnix, max(next.ConfirmedAtUnix, at.Unix())
		}
	}
	m.persist(next)

	return nil
}

// judged is the document that these rules leave: without what has ended, what the owner's list does not have, and what a
// later document or a stand-in took away. Callers hold applyMu.
func (m *netmapManager) judged(c passClock, now time.Time) *control.NetmapResponse {
	doc, later, state := c.doc, c.later, c.state
	if come, _ := c.ended(now); come > 0 {
		doc = withoutEnded(doc, now)
		if later != nil {
			later = withoutEnded(later, now)
		}
		if state != nil {
			state = stateWithoutEnded(state, now)
		}
	}
	if later != nil {
		doc = narrowed(doc, later)
	}
	return m.narrowedByStandIn(m.membership.admit(doc), state)
}

// install puts a document in force that has been judged. Callers hold applyMu.
func (m *netmapManager) install(netmap *control.NetmapResponse, revoked map[string]uint64) error {
	peers, dropped, err := netmapPeers(netmap.Peers, revoked, netmap)
	if err != nil {
		return err
	}
	allowed, relays, err := documentTransports(netmap)
	if err != nil {
		return err
	}
	peers = m.pin.filterPeers(peers)
	peers, dropped = m.enforceable(peers, dropped, netmap)
	m.reconcileAWG(netmap)
	m.reconcileVLESS(netmap, revoked)
	peers, dropped = m.withoutUnservedAWG(peers, dropped, netmap.Peers)
	if m.mux != nil {
		if err := m.dev.ReconfigureTransports(allowed, relays); err != nil {
			return err
		}
	}

	peers, dropped = m.settleHandshakes(peers, dropped)
	owners := ipv6Owners(netmap)
	m.netfilter.RetireIPv6(owners)
	services := serviceAddresses(netmap)
	if err := m.setPeers(m.withKeys(withServices(peers, services))); err != nil {
		return err
	}
	m.installServices(netmap, services)
	m.installForwarding(netmap.Peers, peers)
	m.installEgress(netmap, peers)
	m.installLAN(netmap, peers, revoked)
	m.installMeshDNS(netmap, peers)
	m.decoys.set(netmap.Self.DecoyPorts)
	m.filter.set(netmap.Self.NameFilter)
	m.split.set(netmap.Self.SplitDNS)
	m.router.want(netmap.Self.RouterPort)
	m.lan.keep(netmap.Self.LANShares)

	// The filter is what decides whether a packet passes; the peer set only decides
	// whether it can be carried. A netmap that named a peer the policy denies would
	// still move nothing, because this is the policy the filter enforces.
	m.netfilter.SetIPv6(owners)
	m.netfilter.UpdatePolicy(netmap.ACL)
	m.settleEntrances(netmap)
	m.entrance.set(netmap.Self.EntrancePages)
	m.lan.add(netmap.Self.LANShares)

	m.mu.Lock()
	m.version = netmap.Version
	m.peers = netmap.Peers
	m.transportDocument = netmap
	m.maxStaleness = netmap.MaxStalenessSeconds
	m.failClosed = false
	// The peer set just installed was built without every revoked key.
	m.revocationPending = false
	m.revoked = revoked
	fallback := m.fallback
	m.mu.Unlock()
	m.publishWhois()

	log.Printf("[SOVEREIGN-NODE] Netmap version %d applied: %d peer(s)%s, %s, policy %s, routes %d, staleness bound %ds",
		netmap.Version, len(peers), droppedNote(dropped), handshakeNote(peers), policyNote(netmap.ACL), len(netmap.Routes), netmap.MaxStalenessSeconds)

	// Propagate fresh relay URLs to the DERP fallback manager so peers that
	// lose their UDP direct path get the latest relay selection.
	if fallback != nil {
		urls := relayURLsFromNetmap(netmap)
		fallback.UpdateRelayURLs(urls)
		if len(urls) > 0 {
			log.Printf("[SOVEREIGN-NODE] DERP fallback relay list updated: %d relay(s)", len(urls))
		}
	}

	// Propagate the peers the device now has to the pre-shared key rotation manager
	// so rotating pre-shared keys are continuously derived and installed.
	m.syncPSKPeers(peers)
	return nil
}

// ApplyRevocations removes revoked peers at once, without waiting for a new document.
//
// A revocation is the one update that cannot wait for a version to advance: the point
// of revoking a key is that the tunnel it holds open stops now. atVersion is the netmap
// version the control plane reported alongside the revocation.
func (m *netmapManager) ApplyRevocations(keys []string, atVersion uint64) {
	m.applyMu.Lock()
	defer m.applyMu.Unlock()

	m.mu.Lock()
	newly := 0
	for _, key := range keys {
		k := normaliseKey(key)
		if k == "" {
			continue
		}
		learnedAt, known := m.revoked[k]
		if !known {
			newly++
		}
		if !known || learnedAt < atVersion {
			m.revoked[k] = atVersion
		}
	}
	if newly == 0 && !m.revocationPending {
		m.mu.Unlock()
		return
	}
	failClosed := m.failClosed
	revoked := maps.Clone(m.revoked)
	current := m.peers
	doc := m.transportDocument
	m.mu.Unlock()
	m.publishWhois()
	if m.stored != nil && newly > 0 {
		// A restart before the next document must not bring them back.
		next := *m.stored
		next.Revoked = revoked
		// After the peers are gone: a slow disk must not keep them.
		defer m.persist(next)
	}

	if failClosed {
		// No peer is left to remove, and this must not bring the others back. The next document leaves this key out.
		m.markRevocationPending(false)
		return
	}
	peers, dropped, err := netmapPeers(current, revoked, doc)
	if err == nil {
		peers = m.pin.filterPeers(peers)
	}
	if err != nil {
		m.markRevocationPending(true)
		log.Printf("[SOVEREIGN-NODE] Could not rebuild the peer set after a revocation, retrying at the next heartbeat: %v", err)
		return
	}
	peers, dropped = m.enforceable(peers, dropped, doc)
	peers, dropped = m.withoutUnservedAWG(peers, dropped, current)
	m.reconcileVLESS(doc, revoked)
	peers, dropped = m.settleHandshakes(peers, dropped)
	services := serviceAddresses(doc)
	if err := m.setPeers(m.withKeys(withServices(peers, services))); err != nil {
		m.markRevocationPending(true)
		log.Printf("[SOVEREIGN-NODE] Could not apply %d revocation(s) to the data plane, retrying at the next heartbeat: %v", newly, err)
		return
	}
	m.markRevocationPending(false)
	m.syncPSKPeers(peers)
	m.installServices(doc, services)
	m.installForwarding(current, peers)
	m.installEgress(doc, peers)
	m.installLAN(doc, peers, revoked)
	m.installMeshDNS(doc, peers)

	log.Printf("[SOVEREIGN-NODE] %d peer key(s) revoked: %d peer(s) remain%s", newly, len(peers), droppedNote(dropped))
}

func (m *netmapManager) revokedKeys() map[string]uint64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	return maps.Clone(m.revoked)
}

func (m *netmapManager) markRevocationPending(pending bool) {
	m.mu.Lock()
	m.revocationPending = pending
	m.mu.Unlock()
}

// enforceable drops every peer when the document carries a transport policy and the
// data plane has no multiplexer to enforce it with. That device is the plain UDP
// Bind of a spike lab start: it would carry each peer over UDP whatever the policy
// says, while the node has told the control plane it enforces derp-v2.
func (m *netmapManager) enforceable(peers []dataplane.Peer, dropped []string, doc *control.NetmapResponse) ([]dataplane.Peer, []string) {
	if m.mux != nil || doc == nil || doc.TransportPolicyVersion == "" || len(peers) == 0 {
		return peers, dropped
	}
	log.Printf("[SOVEREIGN-NODE] Transport policy %q cannot be enforced: the data plane started without the transport multiplexer; carrying no peer until the node restarts", doc.TransportPolicyVersion)
	for _, p := range peers {
		dropped = append(dropped, fmt.Sprintf("%.8s unenforceable transport policy", p.PublicKey))
	}
	return nil, dropped
}

// wakingGrace is how long a computer may be awake, in all, before a document that became too old in its sleep takes the
// peers with it: the network comes back some seconds after the computer, and then the control plane answers.
const wakingGrace = time.Minute

// EnforceStaleness removes every peer once the applied document is older than the
// bound the control plane set. It reports whether it changed anything.
func (m *netmapManager) EnforceStaleness(now time.Time) bool {
	m.applyMu.Lock()
	defer m.applyMu.Unlock()

	m.mu.Lock()
	netmapMaxAge := m.stalenessLocked()
	if m.version == 0 || m.failClosed || m.confirmedAt.IsZero() || netmapMaxAge <= 0 {
		m.mu.Unlock()
		return false
	}
	age := now.Sub(m.confirmedAt)
	if age < netmapMaxAge {
		if m.confirmedAt != m.confirmedAt.Round(0) { // measured with Go's clock; a time from a document or a file is not
			age += m.timeAsleep() - m.confirmedAsleep
		}
		if age < netmapMaxAge {
			m.mu.Unlock()
			return false
		}
		if m.overdueSince.IsZero() {
			m.overdueSince = now
		}
		if now.Sub(m.overdueSince) < wakingGrace {
			m.mu.Unlock()
			return false
		}
	}
	m.mu.Unlock()

	if err := m.failClosedLocked(); err != nil {
		log.Printf("[SOVEREIGN-NODE] Could not remove peers after the netmap went stale, retrying at the next check: %v", err)
		return false
	}

	log.Printf("[SOVEREIGN-NODE] The control plane has been unreachable for %s, past the %s staleness bound: every peer removed (fail-closed)",
		age.Round(time.Second), netmapMaxAge)
	return true
}

// Exclude is the node's side of being put out of the mesh (control.ErrExcluded): it removes every peer now, as the
// others have removed it, and forgets the stored document, so that a restart does not bring them back. The next
// heartbeat the control plane accepts fetches the document again.
func (m *netmapManager) Exclude() {
	m.applyMu.Lock()
	defer m.applyMu.Unlock()

	forgetStoredNetmap(m.path)
	m.stored, m.unsaved = nil, false
	if m.Version() == 0 || m.FailedClosed() {
		return
	}
	if err := m.failClosedLocked(); err != nil {
		log.Printf("[SOVEREIGN-NODE] Could not remove peers after the control plane excluded this node, retrying at the next heartbeat: %v", err)
		return
	}
	log.Printf("[SOVEREIGN-NODE] This node is out of the mesh: every peer removed until the control plane admits it again")
}

// leaveIfExcluded is Exclude for a node that has no data plane yet: a refused start must not run on the stored document.
func leaveIfExcluded(err error, identityPath string) {
	if errors.Is(err, control.ErrExcluded) {
		forgetStoredNetmap(netmapPathFor(identityPath))
	}
}

func forgetStoredNetmap(path string) {
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		log.Printf("[SOVEREIGN-NODE] Could not remove the stored netmap at %s: %v", path, err)
	}
}

// failClosedLocked takes every peer, and what was built on them, off the data plane. Callers hold applyMu.
func (m *netmapManager) failClosedLocked() error {
	// First, and also when the peers cannot be removed yet: a thing has no list of people without a document.
	m.lan.keep(nil)
	m.router.want(false)
	m.entrance.set(nil)
	m.installLAN(nil, nil, nil)
	m.installServices(nil, nil)
	if err := m.setPeers(nil); err != nil {
		return err
	}
	m.syncPSKPeers(nil)
	m.installForwarding(nil, nil)
	m.installEgress(nil, nil)
	m.installMeshDNS(nil, nil)
	if m.mux != nil {
		if err := m.dev.ReconfigureTransports(nil, nil); err != nil {
			// No peer is left for a transport to carry; reported, not retried.
			log.Printf("[SOVEREIGN-NODE] Could not withdraw the transports after failing closed: %v", err)
		}
	}
	m.mu.Lock()
	m.failClosed = true
	m.mu.Unlock()
	m.publishWhois()
	return nil
}

// StalenessBound is the bound the applied document carries, or zero when no document
// has been applied.
func (m *netmapManager) StalenessBound() time.Duration {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.stalenessLocked()
}

func (m *netmapManager) stalenessLocked() time.Duration {
	if m.maxStaleness <= 0 {
		return 0
	}
	return time.Duration(m.maxStaleness) * time.Second
}

// WatchStaleness checks the applied document's age, and the ends in it, until the context ends.
//
// It looks at the clock at least once in every interval and never sleeps through to a distant end: a timer stands still
// while the computer sleeps and does not notice a clock that is put right.
//
// A separate loop rather than a check on the heartbeat, because the case it exists for
// is precisely the one where no heartbeat is coming back.
func (m *netmapManager) WatchStaleness(ctx context.Context, interval time.Duration) {
	if interval <= 0 {
		interval = 10 * time.Second
	}
	wait := func() time.Duration { return min(interval, max(m.EnforceEnds(), 10*time.Millisecond)) }
	timer := time.NewTimer(wait())
	defer timer.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case now := <-timer.C:
			m.tendStandIn(ctx)
			m.EnforceStaleness(now)
			timer.Reset(wait())
		}
	}
}

// readPersistedNetmap reads the stored document without applying it.
//
// Separate from LoadPersisted because the device has to be built before a document can
// be applied, and the device's MTU and listen port come out of the document: the
// caller needs to look before it can act.
func readPersistedNetmap(path string) (*persistedNetmap, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}

	var stored persistedNetmap
	if err := json.Unmarshal(raw, &stored); err != nil {
		return nil, fmt.Errorf("stored netmap at %s is not readable: %w", path, err)
	}
	if stored.Netmap == nil {
		return nil, fmt.Errorf("stored netmap at %s carries no document", path)
	}
	if notes, err := readStandInNotes(standInPathFor(path)); err == nil && notes.VouchedAt > 0 {
		stored.vouched = time.Unix(notes.VouchedAt, 0)
	}
	return &stored, nil
}

// LoadPersisted applies the stored document when it is still inside its staleness
// bound.
//
// This is what a node restarted with the control plane down comes up on. A document
// that is too old, unreadable or absent leaves the node at default deny, which is the
// only safe answer: an expired peer set is a peer set the operator may have revoked.
func (m *netmapManager) LoadPersisted(now time.Time) (bool, error) {
	stored, err := readPersistedNetmap(m.path)
	if err != nil {
		if os.IsNotExist(err) {
			return false, nil
		}
		return false, err
	}

	m.applyMu.Lock()
	defer m.applyMu.Unlock()
	// What a stand-in took away may be all that keeps a lost device out. Without it nothing stored is safe.
	if err := m.loadStandIn(); err != nil {
		return false, err
	}
	if stored.Later != nil && !m.standInRuns() {
		stored = stored.settled()
		m.hearHome(stored.Netmap)
		defer m.saveStandIn()
	}
	if m.standIn.notes.LatestAt > 0 {
		now = latest(now, m.standInTime())
	}

	at := stored.trueAt(now)
	age := now.Sub(at)
	if !stored.fresh(now) {
		if stored.Netmap.StandIn != nil {
			m.adopt(stored) // a stand-in may still vouch for it
		}
		log.Printf("[SOVEREIGN-NODE] Stored netmap is %s old, past its %ds bound: staying at default deny",
			age.Round(time.Second), stored.Netmap.MaxStalenessSeconds)
		return false, nil
	}

	m.adopt(stored)
	if err := m.put(stored.Netmap, stored.Later, earliest(time.Unix(stored.FetchedAtUnix, 0), now)); err != nil {
		return false, err
	}
	if m.standIn.notes.LatestAt > 0 {
		m.confirmAge(age)
	} else {
		m.Confirm(at)
	}

	log.Printf("[SOVEREIGN-NODE] Loaded the stored netmap from %s (version %d, age %s)",
		m.path, stored.Netmap.Version, age.Round(time.Second))
	return true, nil
}

// adopt takes a stored document as the one held, without applying it. Callers hold applyMu.
func (m *netmapManager) adopt(stored *persistedNetmap) {
	m.stored = stored
	m.mu.Lock()
	defer m.mu.Unlock()
	version := stored.Netmap.Version
	if stored.Later != nil {
		version = max(version, stored.Later.Version)
	}
	for key, learnedAt := range stored.Revoked {
		// It came after this document, also where both carry the same version: only a later one may withdraw it.
		m.revoked[key] = max(learnedAt, version+1)
	}
}

// persist writes the document with mode 0600, next to the identity key. Callers hold applyMu.
//
// Through a temporary file and a rename, so an interrupted write cannot leave a
// half-written document that the next start would read as the fleet's peer set.
//
// Persistence is what lets the node come back without a control plane. Losing it costs
// that and nothing else, so a failure is reported and not fatal.
func (m *netmapManager) persist(next persistedNetmap) {
	raw, err := json.Marshal(next)
	if err == nil {
		err = writeFileWhole(m.path, raw)
	}
	if err != nil && !m.unsaved {
		log.Printf("[SOVEREIGN-NODE] Could not persist the netmap to %s, trying again at every heartbeat: %v", m.path, err)
	}
	m.stored, m.unsaved = &next, err != nil
}

// port is the UDP port peers reach this node at: the one that was opened, which may not be the one asked for.
func (m *netmapManager) port() uint16 {
	if m.mux != nil {
		if p := m.mux.UDPPort(); p != 0 {
			return p
		}
	}
	return m.listenPort
}

// Endpoints reports this node's candidate addresses for the heartbeat.
func (m *netmapManager) Endpoints() []control.EndpointDesc {
	if m.noEndpoints {
		return nil
	}
	if m.mux == nil {
		return append(m.statedEndpoint(), discoverEndpoints(m.port(), m.stunServer)...)
	}
	local := slices.Concat(m.statedEndpoint(), m.mappedEndpoint(), discoverEndpoints(m.port(), ""))
	return append(local, m.outsideAddresses(local)...)
}

// statedEndpoint is the address the operator gave, first in the list: a peer outside can dial no other. It carries the
// STUN mark because the control plane reads that as "reachable from outside": it puts those first and keeps only
// eight addresses, so on a server with many container networks an unmarked public address was sorted out of the list.
func (m *netmapManager) statedEndpoint() []control.EndpointDesc {
	port := cmp.Or(m.publicEndpoint.Port(), m.publishedPort, m.port())
	if !m.publicEndpoint.Addr().IsValid() || port == 0 {
		return nil
	}
	return []control.EndpointDesc{{IPAddress: m.publicEndpoint.Addr().String(), Port: uint32(port), Protocol: "udp", IsSTUNDiscovered: true}}
}

// ParsePublicEndpoint reads Params.PublicEndpoint, "address" or "address:port".
func ParsePublicEndpoint(s string) (netip.AddrPort, error) {
	if s == "" {
		return netip.AddrPort{}, nil
	}
	at, err := netip.ParseAddrPort(s)
	if err != nil {
		var addr netip.Addr
		if addr, err = netip.ParseAddr(s); err != nil {
			return netip.AddrPort{}, fmt.Errorf("%q is not an address or address:port", s)
		}
		at = netip.AddrPortFrom(addr, 0)
	}
	at = netip.AddrPortFrom(at.Addr().Unmap(), at.Port())
	if a := at.Addr(); !a.IsGlobalUnicast() || a.Zone() != "" || isOverlayAddr(a) {
		return netip.AddrPort{}, fmt.Errorf("%s is not an address other computers can reach", a)
	}
	return at, nil
}

// HasDeclarableAddress says whether an interface of this computer has an address a peer could dial (the list the node
// would declare, before it exists). It is false where the system refuses the list, as on Android, and the caller can then
// start the node on every path instead of on UDP alone (ADR 0044).
func HasDeclarableAddress() bool { return len(discoverEndpoints(1, "")) > 0 }

// canDeclare says whether this node has an address to declare: it was not told to declare none, it has a WireGuard
// port, and either a STUN server may give it one or an interface has one. A node that cannot is dialled by nobody;
// UDP can only work if it speaks first (ADR 0044). The list is read locally, without asking the STUN server.
func (m *netmapManager) canDeclare() bool {
	if m.noEndpoints || m.port() == 0 {
		return false
	}
	return m.stunServer != "" || m.publicEndpoint.Addr().IsValid() || len(discoverEndpoints(m.port(), "")) > 0
}

// profileFlows is how many live flows a gateway remembers for a profile device, in each direction.
const profileFlows = 16384

// installForwarding gives the data plane the gateway's forwarding table (ADR 0029):
// every profile device the peer set just applied kept, with its own compiled policy.
// A node that serves no profile device installs an empty table, which turns
// forwarding off. Callers hold applyMu.
func (m *netmapManager) installForwarding(doc []control.NetmapPeer, kept []dataplane.Peer) {
	if m.setForwarding == nil {
		return
	}
	served := m.servedDevices(kept)
	table := dataplane.NewForwardTable()
	filters := make(map[string]*acl.NetstackFilter)
	for _, p := range doc {
		if !p.Profile || !served(p) {
			continue
		}
		// One filter per device for as long as it is served: its conntrack holds the
		// flows the device opened, and a new document must not cut their replies.
		nf := m.profileFilters[p.NodeID]
		if nf == nil {
			nf = acl.NewNetstackFilterFor(profileFlows)
		}
		// A nil policy leaves the filter at default deny.
		nf.UpdatePolicy(p.ACL)
		filters[p.NodeID] = nf
		for _, raw := range p.AllowedIPs {
			prefix, err := netip.ParsePrefix(strings.TrimSpace(raw))
			if err != nil || !prefix.IsSingleIP() {
				continue
			}
			table.AddDevice(prefix.Addr(), nf)
			if p.EndsAt != "" {
				table.SetPass(prefix.Addr())
			}
		}
	}
	m.profileFilters = filters
	m.setForwarding(table)
	if table.Len() > 0 {
		log.Printf("[SOVEREIGN-NODE] Profile gateway: forwarding for %d device(s), each under its own compiled policy", len(filters))
	}
}

// servedDevices says of a profile device whether this gateway serves it. One with VLESS has no WireGuard peer: it is
// served when its virtual device is.
func (m *netmapManager) servedDevices(kept []dataplane.Peer) func(control.NetmapPeer) bool {
	keys := make(map[string]bool, len(kept))
	for _, p := range kept {
		if p.Profile {
			keys[normaliseKey(p.PublicKey)] = true
		}
	}
	return func(p control.NetmapPeer) bool {
		return keys[normaliseKey(p.PublicKeyHex)] || m.vless.served[p.NodeID] && accessMethodVLESS(p)
	}
}

// --- Conversion --------------------------------------------------------------

func normaliseKey(key string) string {
	return strings.ToLower(strings.TrimSpace(key))
}

// rotatingPSKPeers are the peers whose PSK the epoch rotation derives. A profile
// device (ADR 0029) runs a standard WireGuard app that cannot compute an epoch key:
// it keeps the static PSK its netmap entry carries, and the rotation must not
// overwrite it.
func rotatingPSKPeers(applied []dataplane.Peer) []string {
	keys := make([]string, 0, len(applied))
	for _, p := range applied {
		if p.Profile {
			continue
		}
		keys = append(keys, p.PublicKey)
	}
	return keys
}

// withKeys gives every peer of the rotation the pre-shared key it has now, so that its first handshake uses it. A peer
// whose key cannot be derived goes on without: the rotation reports it.
func (m *netmapManager) withKeys(peers []dataplane.Peer) []dataplane.Peer {
	m.mu.Lock()
	psk := m.psk
	m.mu.Unlock()
	if psk == nil {
		return peers
	}
	out := slices.Clone(peers)
	for i := range out {
		if !out[i].Profile {
			out[i].PresharedKey, _ = psk.Key(out[i].PublicKey)
		}
	}
	return out
}

// syncPSKPeers tells the pre-shared key rotation which peers the device has, after
// the device has taken them. The document is not that list: it still names a revoked
// or malformed peer the device never got, and a key set for one of those is refused
// by the device and logged on every rotation.
func (m *netmapManager) syncPSKPeers(applied []dataplane.Peer) {
	m.mu.Lock()
	psk := m.psk
	m.mu.Unlock()
	if psk != nil {
		psk.SetPeers(rotatingPSKPeers(applied))
	}
}

// staticPSK is a profile device's PSK, or "" when the entry carries none usable. All zeros is how
// WireGuard writes "no pre-shared key".
func staticPSK(p control.NetmapPeer) string {
	k := strings.ToLower(strings.TrimSpace(p.PresharedKeyHex))
	if raw, err := hex.DecodeString(k); err != nil || len(raw) != 32 || !slices.ContainsFunc(raw, func(b byte) bool { return b != 0 }) {
		return ""
	}
	return k
}

// netmapPeers converts the document's peers into device peers.
//
// It returns the peers it dropped rather than silently omitting them: a revoked peer
// and a malformed one mean very different things, and a node that quietly carries
// fewer peers than the control plane sent is a node nobody can debug.
func netmapPeers(in []control.NetmapPeer, revoked map[string]uint64, documents ...*control.NetmapResponse) (peers []dataplane.Peer, dropped []string, err error) {
	for i, p := range in {
		key := normaliseKey(p.PublicKeyHex)
		if _, isRevoked := revoked[key]; isRevoked {
			dropped = append(dropped, fmt.Sprintf("%s revoked", p.NodeID))
			continue
		}
		// A VLESS device is served by a virtual device, not by WireGuard (vless.go).
		if accessMethodVLESS(p) {
			continue
		}

		// A profile device without its PSK would handshake with no PSK at all, which
		// its own configuration refuses: dropping it says so. A mesh peer's PSK is the
		// epoch rotation's, never the document's.
		presharedKey := ""
		if p.Profile {
			if presharedKey = staticPSK(p); presharedKey == "" {
				dropped = append(dropped, fmt.Sprintf("%s profile device without a usable static PSK", p.NodeID))
				continue
			}
		}

		allowed := make([]netip.Prefix, 0, len(p.AllowedIPs))
		for _, raw := range p.AllowedIPs {
			prefix, parseErr := netip.ParsePrefix(strings.TrimSpace(raw))
			if parseErr != nil {
				return nil, nil, fmt.Errorf("netmap peer %d (%s): allowed ip %q: %w", i, p.NodeID, raw, parseErr)
			}
			allowed = append(allowed, prefix)
		}

		// WireGuard holds one endpoint per peer and learns a better one from the
		// first packet it receives. The first candidate is the one to try; the rest
		// exist for a coordinator that does not yet exist (WP-204).
		endpoint := ""
		for _, candidate := range p.Endpoints {
			candidate = strings.TrimSpace(candidate)
			if candidate == "" {
				continue
			}
			if _, _, splitErr := net.SplitHostPort(candidate); splitErr != nil {
				return nil, nil, fmt.Errorf("netmap peer %d (%s): endpoint %q: %w", i, p.NodeID, candidate, splitErr)
			}
			if endpoint == "" {
				endpoint = candidate
			}
		}

		paths, err := peerTransportPaths(p, documents...)
		if err != nil {
			return nil, nil, err
		}
		peers = append(peers, dataplane.Peer{
			Paths:               paths,
			PublicKey:           key,
			Endpoint:            endpoint,
			AllowedIPs:          allowed,
			PersistentKeepalive: p.KeepaliveSeconds,
			PresharedKey:        presharedKey,
			Profile:             p.Profile,
			AWG:                 accessMethodAWG(p),
			Hybrid:              p.HybridHandshake && !p.Profile,
		})
	}

	return peers, dropped, nil
}

// documentTime is when the document was true: when the control plane made it, and never later than when it came, or a
// clock that is ahead over there would put off the staleness bound here.
func documentTime(netmap *control.NetmapResponse, fetchedAt time.Time) time.Time {
	if netmap.GeneratedAtUnix > 0 {
		return earliest(time.Unix(netmap.GeneratedAtUnix, 0), fetchedAt)
	}
	return fetchedAt
}

func droppedNote(dropped []string) string {
	if len(dropped) == 0 {
		return ""
	}
	return fmt.Sprintf(" (%s)", strings.Join(dropped, ", "))
}

func policyNote(policy *acl.CompiledPeerPolicy) string {
	if policy == nil {
		// Not an aside: a document with no policy leaves the filter at default deny,
		// so the node has peers it cannot send anything to.
		return "absent (default deny)"
	}
	return fmt.Sprintf("epoch %d, %d inbound / %d outbound rule(s)",
		policy.Epoch, len(policy.InboundRules), len(policy.OutboundRules))
}

// --- Endpoint discovery ------------------------------------------------------

// discoverEndpoints lists the addresses a peer could plausibly dial this node at.
//
// Loopback, link-local and unspecified addresses are left out: they mean something
// different on every machine that reads them, so handing one to a peer sends it to
// itself. The control plane rejects them as well, and doing it here too keeps the
// heartbeat honest rather than relying on the far side to clean up.
func discoverEndpoints(listenPort uint16, stunServer string) []control.EndpointDesc {
	if listenPort == 0 {
		return nil
	}

	var out []control.EndpointDesc

	ifaces, err := net.Interfaces()
	if err != nil {
		log.Printf("[SOVEREIGN-NODE] Could not enumerate interfaces for endpoint discovery: %v", err)
	}

	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 {
			continue
		}
		addrs, addrErr := iface.Addrs()
		if addrErr != nil {
			continue
		}
		for _, a := range addrs {
			ipNet, ok := a.(*net.IPNet)
			if !ok {
				continue
			}
			addr, ok := netip.AddrFromSlice(ipNet.IP)
			if !ok {
				continue
			}
			addr = addr.Unmap()
			if addr.IsLoopback() || addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() || addr.IsUnspecified() {
				continue
			}
			// The overlay addresses are inside the tunnel. Advertising one as a place
			// to reach the tunnel would be a loop.
			if isOverlayAddr(addr) {
				continue
			}
			out = append(out, control.EndpointDesc{
				IPAddress: addr.String(),
				Port:      uint32(listenPort),
				Protocol:  "udp",
			})
		}
	}

	if stunServer != "" {
		if reflexive, stunErr := nat.QuerySTUN(stunServer, 3*time.Second, nil); stunErr == nil && reflexive != nil {
			addr, ok := netip.AddrFromSlice(reflexive.IP)
			if ok && !addr.Unmap().IsUnspecified() {
				// The reflexive *address* is measured; the port is not. STUN mapped a
				// probe socket, not the WireGuard socket, so its mapped port belongs
				// to the probe. Pairing the measured address with the configured
				// listen port is a candidate, which is what an endpoint is, and it is
				// only correct through a NAT that preserves ports. This is the way of a
				// node without a Mux; with one, watchNetwork asks from the WireGuard
				// socket itself.
				out = append(out, control.EndpointDesc{
					IPAddress:        addr.Unmap().String(),
					Port:             uint32(listenPort),
					Protocol:         "udp",
					IsSTUNDiscovered: true,
				})
			}
		} else if stunErr != nil {
			log.Printf("[SOVEREIGN-NODE] STUN endpoint discovery against %s failed: %v", stunServer, stunErr)
		}
	}

	return out
}

// overlayRanges are the mesh's own address ranges, which are inside the tunnel.
var overlayRanges = []netip.Prefix{
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("fd7a:115c:a1e0::/48"),
}

func isOverlayAddr(addr netip.Addr) bool {
	for _, prefix := range overlayRanges {
		if prefix.Contains(addr) {
			return true
		}
	}
	return false
}

// lanAdmits says whether the policy in force lets a device of the network use a TCP port of this node.
func (m *netmapManager) lanAdmits(device netip.Addr, port uint16) bool {
	return isOverlayAddr(device) && m.netfilter.EvaluateInbound(device.AsSlice(), 0, port, acl.ProtocolTCP) == nil
}

func (h *netmapHolder) lanReport(request *control.HeartbeatRequest) {
	if m := h.get(); m != nil {
		request.LANShares = m.lan.states()
		request.NameFilter = m.filter.report()
		request.SplitDNS = m.split.report()
		request.RouterPort = m.router.report()
		if m.door != nil {
			request.DoorPages = m.door.states()
			request.DoorRequest = m.door.request()
			request.LinkUses = m.door.linkUses()
		}
	}
}
