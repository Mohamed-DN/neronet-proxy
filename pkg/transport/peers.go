package transport

import (
	"encoding/hex"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"golang.zx2c4.com/wireguard/conn"
)

// timer and clock exist so the staggered fallback can be driven by a fake clock in
// tests. time.AfterFunc satisfies the first.
type timer interface{ Stop() bool }

type clock interface {
	AfterFunc(d time.Duration, f func()) timer
}

type realClock struct{}

func (realClock) AfterFunc(d time.Duration, f func()) timer { return time.AfterFunc(d, f) }

// PathSpec is one place a peer may be reached: a transport and an address in that
// transport's own notation ("203.0.113.7:51820" for udp, "eu-central/<peer key>" for
// derp).
type PathSpec struct {
	Transport string
	Address   string
}

// candidate is a parsed PathSpec.
type candidate struct {
	tr   string
	addr string
	ep   conn.Endpoint
}

func (c candidate) same(tr string, ep conn.Endpoint) bool {
	return c.tr == tr && c.ep.DstToString() == ep.DstToString()
}

// attempt is one handshake initiation raced over the peer's paths.
type attempt struct {
	index    uint32
	answered bool
	timers   []timer
	message  []byte // the initiation, to repeat over a path that could not take it or was not known yet
	sentAt   time.Time
}

// peerState is what the Mux knows about one WireGuard peer: where it may be reached, and
// how the last initiation toward it fared.
type peerState struct {
	key  string // lower-case hex of the peer's public key
	pub  [32]byte
	mac1 [32]byte

	mu    sync.Mutex
	paths []candidate // preference order

	// fails counts initiations in a row that nothing answered. It rotates which path an
	// initiation tries first, so a path that swallows the initiation (or whose return
	// leg is blocked) cannot be the first choice for ever: the responder consumes the
	// first copy it receives, and a second identical copy is dropped as a replay, so
	// without the rotation a path that is up in one direction only would win every
	// race and never complete.
	fails             int
	winner            string // transport that answered the last initiation
	attempt           *attempt
	lastAuthenticated time.Time
	dataTimers        []timer
	dataRacing        bool
	dataGeneration    uint64
	dataBatch         [][]byte  // what still waits for its turn on some path
	dataSince         time.Time // when that was first sent
	climb             climb     // the way back to a better path (upgrade.go)

	// profile marks a profile device on a gateway (ADR 0029): it has no declared path,
	// and roamAddr is the one UDP address the Mux has bound to it, from a handshake
	// answer whose MAC1 named it or from data WireGuard authenticated (roam.go). Nothing
	// else may be sent to an address on its behalf.
	profile  bool
	roamAddr string
	roamEP   conn.Endpoint
	gave     []uint32 // the indexes of the device's latest sessions, as this gateway chose them

	// A mesh peer that declares no UDP path that works may be given one learned address (learned.go, ADR 0044).
	// It is never part of paths.
	learnedAddr      string
	learnedEP        conn.Endpoint
	learnedConfirmed bool
	learnedUntil     time.Time
	lastDeclaredAuth time.Time // the last authenticated packet over a declared UDP path
}

type peerTable struct {
	mu      sync.RWMutex
	byKey   map[string]*peerState
	pending map[uint32]*peerState // sender index of the latest initiation -> peer
}

func newPeerTable() *peerTable {
	return &peerTable{
		byKey:   make(map[string]*peerState),
		pending: make(map[uint32]*peerState),
	}
}

func normaliseKey(key string) (string, [32]byte, error) {
	var pub [32]byte
	k := strings.ToLower(strings.TrimSpace(key))
	raw, err := hex.DecodeString(k)
	if err != nil || len(raw) != 32 {
		return "", pub, fmt.Errorf("transport: peer key %q is not 32 bytes of hex", key)
	}
	copy(pub[:], raw)
	return k, pub, nil
}

// SetPeerPaths declares where a peer may be reached. Paths are tried in transport
// preference order (Order); within one transport they keep the order given. A path on a
// transport that is not allowed, or not built, is an error, not a silent omission: the
// caller filters by policy first, and a path that slipped through is a bug to find.
//
// The peer's state, and so the endpoint wireguard-go already holds for it, survives a
// second call: only the path list changes.
func (m *Mux) SetPeerPaths(key string, specs []PathSpec) error {
	k, pub, err := normaliseKey(key)
	if err != nil {
		return err
	}

	allowed := m.allowed.Load()
	paths := make([]candidate, 0, len(specs))
	for _, s := range specs {
		name := strings.ToLower(strings.TrimSpace(s.Transport))
		spec, ok := lookup(name)
		if !ok {
			return fmt.Errorf("%w: %q", ErrNotBuilt, name)
		}
		if !allowed.has(name) {
			return fmt.Errorf("%w: %q", ErrNotAllowed, name)
		}
		ep, err := spec.ParseEndpoint(s.Address)
		if err != nil {
			return fmt.Errorf("transport: %s endpoint %q: %w", name, s.Address, err)
		}
		paths = append(paths, candidate{tr: name, addr: s.Address, ep: ep})
	}
	sort.SliceStable(paths, func(i, j int) bool { return Rank(paths[i].tr) < Rank(paths[j].tr) })

	m.peers.mu.Lock()
	ps, known := m.peers.byKey[k]
	if !known {
		ps = &peerState{key: k, pub: pub, mac1: mac1Key(pub)}
		m.peers.byKey[k] = ps
	}
	m.peers.mu.Unlock()

	ps.mu.Lock()
	// Declared paths make it a mesh peer: whatever address a profile device had bound
	// is no longer its.
	ps.profile = false
	ps.roamAddr = ""
	ps.roamEP = nil
	ps.gave = nil
	unchanged := len(paths) == len(ps.paths)
	if unchanged {
		for i, p := range paths {
			if p.tr != ps.paths[i].tr || p.addr != ps.paths[i].addr {
				unchanged = false
				break
			}
		}
	}
	if unchanged {
		ps.mu.Unlock()
		return nil
	}
	ps.paths = paths
	ps.winner = ""
	ps.climb = climb{}
	// A handshake nobody answered yet goes over the new paths too. WireGuard itself would only try again 5 s after the last
	// time, and a node that has just started usually learns its peers' addresses right after its first try.
	again := ps.attempt
	if again != nil {
		for _, t := range again.timers {
			t.Stop()
		}
		again.timers = nil
		if again.answered || time.Since(again.sentAt) > initiationLife {
			again = nil
		}
		ps.attempt = again
	}
	for _, t := range ps.dataTimers {
		t.Stop()
	}
	ps.dataTimers = nil
	// So does a batch still waiting for its turn on the other paths. It may be the answer to a handshake, and the
	// path it has already taken may lead nowhere.
	batch, since := ps.dataBatch, ps.dataSince
	if time.Since(since) > initiationLife {
		batch = nil
	}
	ps.dataRacing = false
	ps.dataBatch = nil
	ps.mu.Unlock()
	if again != nil {
		_ = m.raceInitiation(ps, again, nil)
	}
	if batch != nil {
		_ = m.race(ps, nil, batch, since)
	}
	return nil
}

// PeerSnapshot is the Mux's record of a set of peers at one moment, enough to put
// them back exactly as they were. It exists so a caller that changes the Mux and
// then fails to change the thing it must agree with can undo the Mux part.
type PeerSnapshot struct {
	peers map[string]peerSnap
}

type peerSnap struct {
	existed  bool
	state    *peerState // the endpoints the device holds lead to it
	profile  bool
	paths    []candidate
	roamAddr string
	roamEP   conn.Endpoint
}

// SnapshotPeers records the state of the given peers, including that some of them
// do not exist yet.
func (m *Mux) SnapshotPeers(keys []string) PeerSnapshot {
	snap := PeerSnapshot{peers: make(map[string]peerSnap, len(keys))}
	for _, key := range keys {
		k, _, err := normaliseKey(key)
		if err != nil {
			continue
		}
		ps := m.peerByKey(k)
		if ps == nil {
			snap.peers[k] = peerSnap{}
			continue
		}
		ps.mu.Lock()
		snap.peers[k] = peerSnap{
			existed:  true,
			state:    ps,
			profile:  ps.profile,
			paths:    append([]candidate(nil), ps.paths...),
			roamAddr: ps.roamAddr,
			roamEP:   ps.roamEP,
		}
		ps.mu.Unlock()
	}
	return snap
}

// RestorePeers puts the peers in the snapshot back: a peer that did not exist is
// removed, one that did gets its paths, profile flag and roaming address back (and
// is re-created if it was removed in the meantime).
func (m *Mux) RestorePeers(snap PeerSnapshot) {
	for k, was := range snap.peers {
		if !was.existed {
			m.RemovePeer(k)
			continue
		}
		// The same object as before, not a new one with the same contents: the device keeps the endpoint it had, which
		// leads to this one, and would send into nothing.
		ps := was.state
		m.peers.mu.Lock()
		m.peers.byKey[k] = ps
		m.peers.mu.Unlock()

		ps.mu.Lock()
		ps.paths = append([]candidate(nil), was.paths...)
		ps.profile = was.profile
		ps.roamAddr = was.roamAddr
		ps.roamEP = was.roamEP
		ps.winner = ""
		if ps.attempt != nil {
			for _, t := range ps.attempt.timers {
				t.Stop()
			}
			ps.attempt = nil
		}
		ps.mu.Unlock()
	}
}

// RemovePeer forgets a peer's paths and cancels anything still scheduled for it.
func (m *Mux) ValidatePeerPaths(key string, specs []PathSpec) error {
	if _, _, err := normaliseKey(key); err != nil {
		return err
	}
	for _, s := range specs {
		name := strings.ToLower(strings.TrimSpace(s.Transport))
		spec, ok := lookup(name)
		if !ok {
			return ErrNotBuilt
		}
		if !m.Allows(name) {
			return ErrNotAllowed
		}
		if _, err := spec.ParseEndpoint(s.Address); err != nil {
			return err
		}
	}
	return nil
}

func (m *Mux) RemovePeer(key string) {
	k, _, err := normaliseKey(key)
	if err != nil {
		return
	}

	m.peers.mu.Lock()
	ps := m.peers.byKey[k]
	delete(m.peers.byKey, k)
	m.peers.mu.Unlock()

	if ps != nil {
		m.dropAttempt(ps)
		ps.mu.Lock()
		ps.paths = nil
		ps.learnedAddr, ps.learnedEP, ps.learnedConfirmed = "", nil, false
		ps.mu.Unlock()
	}
}

// PeerEndpoint is the endpoint string to give wireguard-go for a peer declared with
// SetPeerPaths. It names the peer, not a place, so the Mux decides where each packet
// goes.
func PeerEndpoint(key string) string {
	return "peer://" + strings.ToLower(strings.TrimSpace(key))
}

// NoEndpoint is the endpoint string for a peer that has no path: every send to it
// fails. wireguard-go cannot unset an endpoint, and one it learned by roaming would
// otherwise keep carrying packets after the policy that allowed them was withdrawn.
const NoEndpoint = "none://"

// PeerPaths lists a peer's declared paths as endpoint strings, for diagnostics and
// tests.
func (m *Mux) PeerPaths(key string) []string {
	k, _, err := normaliseKey(key)
	if err != nil {
		return nil
	}
	m.peers.mu.RLock()
	ps := m.peers.byKey[k]
	m.peers.mu.RUnlock()
	if ps == nil {
		return nil
	}

	ps.mu.Lock()
	defer ps.mu.Unlock()
	out := make([]string, 0, len(ps.paths))
	for _, c := range ps.paths {
		out = append(out, c.tr+"://"+c.addr)
	}
	return out
}

func (m *Mux) peerByKey(k string) *peerState {
	m.peers.mu.RLock()
	defer m.peers.mu.RUnlock()
	return m.peers.byKey[k]
}

// identify finds the configured peer an initiation is addressed to, by checking its MAC1
// against each peer's public key. An initiation carries no other plaintext identifier of
// its destination, and the endpoint object wireguard-go passes to Send may have been
// replaced by roaming since the peer was configured.
func (m *Mux) identify(init []byte) *peerState {
	m.peers.mu.RLock()
	defer m.peers.mu.RUnlock()
	for _, ps := range m.peers.byKey {
		if handshakeIsFor(init, ps.mac1) {
			return ps
		}
	}
	return nil
}

// dropAttempt cancels the timers of a peer's outstanding initiation and forgets its
// index.
func (m *Mux) dropAttempt(ps *peerState) {
	ps.mu.Lock()
	a := ps.attempt
	ps.attempt = nil
	if a != nil {
		for _, t := range a.timers {
			t.Stop()
		}
		a.timers = nil
	}
	for _, t := range ps.dataTimers {
		t.Stop()
	}
	ps.dataTimers = nil
	ps.dataBatch = nil
	ps.dataRacing = false
	ps.mu.Unlock()

	if a != nil {
		m.peers.mu.Lock()
		if m.peers.pending[a.index] == ps {
			delete(m.peers.pending, a.index)
		}
		m.peers.mu.Unlock()
	}
}

// ConfirmAuthenticated is called only by the WireGuard state sampler after a new
// authenticated handshake or receive counter. A wire type or receiver index is public
// and cannot prove liveness, so the receive path never calls this method.
func (m *Mux) ConfirmAuthenticated(key, address string) bool {
	k, _, err := normaliseKey(key)
	if err != nil {
		return false
	}
	ps := m.peerByKey(k)
	if ps == nil {
		return false
	}

	tr, addr, ok := strings.Cut(address, "://")
	if !ok || !m.Allows(tr) {
		return false
	}
	ps.mu.Lock()
	permitted := m.peerAllowsLocked(ps, tr, addr)
	if !permitted {
		ps.mu.Unlock()
		// WireGuard moved the peer's endpoint to an address no path of the peer has, after authenticating a packet
		// from it: that is what a node that declares nothing looks like (ADR 0044). Only UDP, and only while no
		// declared path works.
		if tr != UDP || !m.learnFromSampler(ps, addr) {
			return false
		}
		ps.mu.Lock()
	} else if tr == UDP {
		if ps.learnedAddr == addr {
			ps.learnedConfirmed, ps.learnedUntil = true, m.clockNow().Add(learnedConfirmedTTL)
		} else {
			ps.lastDeclaredAuth = m.clockNow()
		}
	}
	defer ps.mu.Unlock()
	ps.lastAuthenticated = time.Now()
	ps.winner = tr
	ps.fails = 0
	// The race is over (the next stale send starts a new one), but the copies it
	// scheduled still go out: the confirmed path is the way in, which says nothing
	// about the first path the race used on the way out.
	ps.dataRacing = false
	return true
}

// ConfirmHandshake ends the race of this node's last initiation. Like ConfirmAuthenticated it is called only by the
// WireGuard state sampler, and only when a handshake with the peer was completed: data alone does not prove it. A
// session is renewed while the old one still carries data, perhaps over a later path than the one tried first, and
// taking that data for the answer kept every renewal from the path that works until the old session had run out.
func (m *Mux) ConfirmHandshake(key string) {
	k, _, err := normaliseKey(key)
	if err != nil {
		return
	}
	ps := m.peerByKey(k)
	if ps == nil {
		return
	}
	ps.mu.Lock()
	defer ps.mu.Unlock()
	a := ps.attempt
	if a == nil || a.answered {
		return
	}
	a.answered = true
	for _, t := range a.timers {
		t.Stop()
	}
	a.timers = nil
	ps.fails = 0
}

func (m *Mux) PeerAllows(key, address string) bool {
	k, _, err := normaliseKey(key)
	if err != nil {
		return false
	}
	ps := m.peerByKey(k)
	if ps == nil {
		return false
	}
	tr, addr, ok := strings.Cut(address, "://")
	if !ok || !m.Allows(tr) {
		return false
	}
	ps.mu.Lock()
	defer ps.mu.Unlock()
	return m.peerAllowsLocked(ps, tr, addr)
}

// raceData also covers live WireGuard sessions: a blackholed UDP socket can return
// success while the existing transport key remains usable for minutes. At most one
// bounded packet batch per peer is raced; only authenticated receive evidence stops it.
func (m *Mux) raceData(ps *peerState, own *endpoint, bufs [][]byte) error {
	return m.race(ps, own, bufs, time.Now())
}

// race is raceData for a batch first sent at since. Without an endpoint of its own the batch is a repeated one, and a
// race that has begun in the meantime goes first.
func (m *Mux) race(ps *peerState, own *endpoint, bufs [][]byte, since time.Time) error {
	ps.mu.Lock()
	if ps.dataRacing {
		ps.mu.Unlock()
		if own == nil {
			return nil
		}
		return m.sendCandidate(ps, candidate{tr: own.tr, ep: own.inner}, bufs)
	}
	copyOf := make([][]byte, len(bufs))
	for i, b := range bufs {
		copyOf[i] = append([]byte(nil), b...)
	}
	ps.dataRacing = true
	ps.dataBatch, ps.dataSince = copyOf, since
	ps.dataGeneration++
	generation := ps.dataGeneration
	// Copies left over from an earlier race (one a confirmation ended) are of an
	// older generation and would be skipped anyway; stopping them keeps the list
	// bounded.
	for _, t := range ps.dataTimers {
		t.Stop()
	}
	ps.dataTimers = nil
	ps.mu.Unlock()
	cands := m.candidates(ps, nil)
	if len(cands) == 0 {
		ps.mu.Lock()
		if ps.dataGeneration == generation {
			ps.dataRacing = false
			ps.dataBatch = nil
		}
		ps.mu.Unlock()
		return ErrNoPath
	}
	// Nothing answers a keepalive, so silence after one is no evidence against the path it took. Counting it
	// would rotate the order, and the next keepalive of an idle tunnel would go to the relay first and move the
	// peer there although UDP works.
	unanswerable := onlyKeepalives(bufs)
	var firstErr error
	for i, c := range cands {
		if i == 0 {
			firstErr = m.sendCandidate(ps, c, bufs)
			continue
		}
		cand := c
		t := m.clock.AfterFunc(time.Duration(i)*m.stagger, func() {
			// Only a newer race or a change of paths withdraws this copy, not an
			// authenticated receive: that is evidence about the way in, and the copy
			// already sent on the first path may be dropped on the way out.
			ps.mu.Lock()
			current := ps.dataGeneration == generation
			ps.mu.Unlock()
			if current {
				_ = m.sendCandidate(ps, cand, copyOf)
			}
		})
		ps.mu.Lock()
		ps.dataTimers = append(ps.dataTimers, t)
		ps.mu.Unlock()
	}
	t := m.clock.AfterFunc(time.Duration(len(cands)+1)*m.stagger, func() {
		ps.mu.Lock()
		if ps.dataGeneration == generation {
			ps.dataTimers = nil
			ps.dataBatch = nil
			if ps.dataRacing && !unanswerable {
				ps.fails++
			}
			ps.dataRacing = false
		}
		ps.mu.Unlock()
	})
	ps.mu.Lock()
	ps.dataTimers = append(ps.dataTimers, t)
	ps.mu.Unlock()
	return firstErr
}

func (m *Mux) peerAllowsLocked(ps *peerState, tr, addr string) bool {
	if ps.profile && tr == UDP && ps.roamAddr != "" && addr == ps.roamAddr {
		return true
	}
	if m.learnedAllowsLocked(ps, tr, addr) {
		return true
	}
	for _, p := range ps.paths {
		if p.tr != tr {
			continue
		}
		if p.ep.DstToString() == addr {
			return true
		}
		if tr == DERP {
			relay, pub, ok := strings.Cut(addr, "/")
			if !ok || pub != ps.key {
				return false
			}
			if m.relayIDs.Load().has(relay) {
				return true
			}
		}
	}
	return false
}

// SetProfilePeer registers a profile device (ADR 0029): a WireGuard peer with no
// declared path, which the gateway answers wherever its handshake came from. Only UDP
// is used for it.
func (m *Mux) SetProfilePeer(key string) error {
	k, pub, err := normaliseKey(key)
	if err != nil {
		return err
	}
	m.peers.mu.Lock()
	ps, known := m.peers.byKey[k]
	if !known {
		ps = &peerState{key: k, pub: pub, mac1: mac1Key(pub)}
		m.peers.byKey[k] = ps
	}
	m.peers.mu.Unlock()

	ps.mu.Lock()
	defer ps.mu.Unlock()
	if !ps.profile {
		ps.paths = nil
		ps.winner = ""
		ps.roamAddr = ""
		ps.roamEP = nil
		ps.learnedAddr, ps.learnedEP, ps.learnedConfirmed = "", nil, false
	}
	ps.profile = true
	return nil
}

// hasProfilePeer reports whether this node serves any profile device, i.e. is a gateway.
func (m *Mux) hasProfilePeer() bool {
	m.peers.mu.RLock()
	defer m.peers.mu.RUnlock()
	for _, ps := range m.peers.byKey {
		ps.mu.Lock()
		p := ps.profile
		ps.mu.Unlock()
		if p {
			return true
		}
	}
	return false
}

// bindProfile binds addr to the profile device every packet in bufs is a handshake
// message for, and returns it; nil when any packet is not a handshake message whose
// MAC1 names one and the same profile device: a handshake answer wireguard-go produced
// after authenticating the device's initiation. Data establishes a binding only through
// follow (roam.go).
func (m *Mux) bindProfile(bufs [][]byte, inner conn.Endpoint) *peerState {
	m.peers.mu.RLock()
	defer m.peers.mu.RUnlock()
	var target *peerState
	for _, b := range bufs {
		var found *peerState
		for _, ps := range m.peers.byKey {
			ps.mu.Lock()
			p := ps.profile
			ps.mu.Unlock()
			if p && handshakeIsFor(b, ps.mac1) {
				found = ps
				break
			}
		}
		if found == nil || (target != nil && found != target) {
			return nil
		}
		target = found
	}
	if target == nil || !m.giveAddressLocked(target, inner) {
		return nil
	}
	return target
}

func (m *Mux) incomingPeer(tr, addr string) *peerState {
	if tr == DERP {
		_, key, ok := strings.Cut(addr, "/")
		if !ok {
			return nil
		}
		ps := m.peerByKey(key)
		if ps == nil {
			return nil
		}
		ps.mu.Lock()
		allowed := m.peerAllowsLocked(ps, tr, addr)
		ps.mu.Unlock()
		if allowed {
			return ps
		}
		return nil
	}
	m.peers.mu.RLock()
	defer m.peers.mu.RUnlock()
	for _, ps := range m.peers.byKey {
		ps.mu.Lock()
		allowed := m.peerAllowsLocked(ps, tr, addr)
		ps.mu.Unlock()
		if allowed {
			return ps
		}
	}
	return nil
}

func (m *Mux) sendCandidate(ps *peerState, c candidate, bufs [][]byte) error {
	ps.mu.Lock()
	defer ps.mu.Unlock()
	if !m.peerAllowsLocked(ps, c.tr, c.ep.DstToString()) {
		return ErrNotAllowed
	}
	return m.sendOne(c.tr, c.ep, bufs)
}

// candidates is the peer's paths for one initiation, in the order to try them: the
// place the packet would go anyway first within its transport (it may be a roamed
// address more current than the configured ones), transports in preference order, the
// whole list rotated by the number of unanswered initiations. Paths on a transport that
// is not allowed or not open are left out.
func (m *Mux) candidates(ps *peerState, own *endpoint) []candidate {
	ps.mu.Lock()
	list := make([]candidate, len(ps.paths), len(ps.paths)+2)
	copy(list, ps.paths)
	fails := ps.fails
	// A profile device's only path is the address its last handshake was answered at.
	if ps.profile && ps.roamEP != nil {
		list = append(list, candidate{tr: UDP, addr: ps.roamAddr, ep: ps.roamEP})
	}
	// A learned address is used only while no declared UDP path works (ADR 0044), and then it goes first among the UDP
	// paths: an authenticated packet came from it, and none has come from the declared ones. While a declared path
	// works the learned address is not a candidate at all.
	now := m.clockNow()
	if addr, ep := m.learnedLocked(ps, now); addr != "" && !ps.declaresUDPLocked(addr) && !declaredUDPWorksLocked(ps, now) {
		at := len(list)
		for i, c := range list {
			if Rank(c.tr) >= Rank(UDP) {
				at = i
				break
			}
		}
		list = append(list, candidate{})
		copy(list[at+1:], list[at:])
		list[at] = candidate{tr: UDP, addr: addr, ep: ep}
	}
	ps.mu.Unlock()

	if own != nil && own.inner != nil && own.tr != trNone {
		dup := false
		for _, c := range list {
			if c.same(own.tr, own.inner) {
				dup = true
				break
			}
		}
		if !dup {
			at := len(list)
			for i, c := range list {
				if Rank(c.tr) >= Rank(own.tr) {
					at = i
					break
				}
			}
			list = append(list, candidate{})
			copy(list[at+1:], list[at:])
			list[at] = candidate{tr: own.tr, addr: own.inner.DstToString(), ep: own.inner}
		}
	}

	allowed := m.allowed.Load()
	m.openMu.RLock()
	usable := list[:0]
	for _, c := range list {
		if _, isOpen := m.open[c.tr]; isOpen && allowed.has(c.tr) {
			usable = append(usable, c)
		}
	}
	m.openMu.RUnlock()

	if len(usable) > 1 && fails > 0 {
		r := fails % len(usable)
		usable = append(usable[r:len(usable):len(usable)], usable[:r]...)
	}
	return usable
}

// sendInitiation sends one handshake initiation toward a peer, racing it over the
// peer's paths (Happy Eyeballs, RFC 8305). The first path in preference order gets it at
// once; each later path gets a copy a further m.stagger on, unless a handshake answer
// has arrived by then. The responder consumes the first copy to reach it and drops the
// rest as replays, and wireguard-go's own roaming moves the peer to whichever path the
// answer came back on, so no selection state lives anywhere but in the packets.
//
// A path that is allowed in principle but not usable now is skipped, so one dead
// transport never delays the handshake by its slot in the queue.
func (m *Mux) sendInitiation(ep *endpoint, buf []byte) error {
	ps := ep.peer.Load()
	if ps == nil {
		if ps = m.identify(buf); ps != nil {
			ep.peer.Store(ps)
		}
	}
	if ps == nil {
		// Not a peer the Mux was told about: send it where the endpoint says, if the
		// endpoint says anything.
		return m.sendConcrete(ep, [][]byte{buf})
	}

	index := initiationIndex(buf)

	// The previous initiation, if nothing answered it, counts as a failure before the
	// order of paths for this one is worked out: the first choice moves on this very
	// initiation, not the next.
	ps.mu.Lock()
	prev := ps.attempt
	if prev != nil {
		if !prev.answered {
			ps.fails++
		}
		for _, t := range prev.timers {
			t.Stop()
		}
		prev.timers = nil
	}
	att := &attempt{index: index, message: append([]byte(nil), buf...), sentAt: time.Now()}
	ps.attempt = att
	ps.mu.Unlock()

	m.peers.mu.Lock()
	if prev != nil && m.peers.pending[prev.index] == ps {
		delete(m.peers.pending, prev.index)
	}
	m.peers.pending[index] = ps
	m.peers.mu.Unlock()

	return m.raceInitiation(ps, att, ep)
}

const (
	// initiationLife is how long an unanswered initiation may be repeated. WireGuard makes a new one after 5 s.
	initiationLife = 4500 * time.Millisecond
	// initiationRetry is how soon it is offered again to a path that could not take it, as a relay still connecting.
	initiationRetry = 300 * time.Millisecond
)

// offer sends an initiation over one path, and again a little later for as long as the path refuses it and nobody
// has answered.
func (m *Mux) offer(ps *peerState, att *attempt, c candidate) error {
	err := m.sendCandidate(ps, c, [][]byte{att.message})
	if err == nil || errors.Is(err, ErrNotAllowed) || time.Since(att.sentAt) > initiationLife {
		return err
	}
	m.later(ps, att, initiationRetry, c)
	return err
}

func (m *Mux) later(ps *peerState, att *attempt, after time.Duration, c candidate) {
	ps.mu.Lock()
	defer ps.mu.Unlock()
	if att.answered || ps.attempt != att {
		return
	}
	att.timers = append(att.timers, m.clock.AfterFunc(after, func() {
		ps.mu.Lock()
		skip := att.answered || ps.attempt != att
		ps.mu.Unlock()
		if !skip {
			_ = m.offer(ps, att, c)
		}
	}))
}

// raceInitiation offers an initiation to every path of the peer, the first one now and each next one a stagger later.
func (m *Mux) raceInitiation(ps *peerState, att *attempt, ep *endpoint) error {
	cands := m.candidates(ps, ep)
	if len(cands) == 0 {
		return ErrNoPath
	}

	var (
		lastErr error
		sent    bool
		slot    int
	)
	for _, c := range cands {
		if !sent {
			if err := m.offer(ps, att, c); err != nil {
				lastErr = err
				continue
			}
			sent = true
			continue
		}
		slot++
		m.later(ps, att, time.Duration(slot)*m.stagger, c)
	}

	if !sent {
		// Nothing could be sent now. Anything scheduled still goes out; report the
		// failure only if nothing is pending either.
		if slot == 0 {
			if lastErr == nil {
				lastErr = ErrNoPath
			}
			return lastErr
		}
	}
	return nil
}
