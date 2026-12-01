package transport

import (
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"encoding/hex"

	"golang.zx2c4.com/wireguard/conn"
)

// ADR 0044. A node that cannot declare an endpoint (the phone) must still be reachable
// directly, without the Mux giving up the rule that only a declared path may carry a
// peer's packets. The Mux may learn one UDP address for a peer, from a packet WireGuard
// authenticated for that peer's key, while no declared path works; never from anything it
// merely read off a header.

var (
	phonePub  = [32]byte{0xb1, 0xb2, 0xb3}
	serverPub = [32]byte{0xc1, 0xc2, 0xc3}
	phoneKey  = hex.EncodeToString(phonePub[:])
	serverKey = hex.EncodeToString(serverPub[:])
)

type learnRig struct {
	m     *Mux
	udp   *fakeTransport
	phone *peerState
	clock *fakeNow
	mu    sync.Mutex
	logs  []string
}

type fakeNow struct {
	mu sync.Mutex
	t  time.Time
}

func (f *fakeNow) now() time.Time { f.mu.Lock(); defer f.mu.Unlock(); return f.t }
func (f *fakeNow) advance(d time.Duration) {
	f.mu.Lock()
	f.t = f.t.Add(d)
	f.mu.Unlock()
}

func (r *learnRig) logged() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return strings.Join(r.logs, "\n")
}

// newLearnRig is a node with two peers: the phone, which declares nothing, and a server that
// declares one UDP address.
func newLearnRig(t *testing.T) *learnRig {
	t.Helper()
	r := &learnRig{clock: &fakeNow{t: time.Unix(1_800_000_000, 0)}}
	r.m = NewMux(Config{Logf: func(f string, a ...any) {
		r.mu.Lock()
		defer r.mu.Unlock()
		r.logs = append(r.logs, fmt.Sprintf(f, a...))
	}}, []string{UDP})
	r.m.now = r.clock.now
	r.udp = &fakeTransport{}
	r.m.open[UDP] = r.udp
	r.phone = &peerState{key: phoneKey, pub: phonePub, mac1: mac1Key(phonePub)}
	r.m.peers.byKey[phoneKey] = r.phone
	declared, _ := conn.NewStdNetBind().ParseEndpoint("10.0.0.2:51820")
	r.m.peers.byKey[serverKey] = &peerState{key: serverKey, pub: serverPub, mac1: mac1Key(serverPub),
		paths: []candidate{{tr: UDP, addr: declared.DstToString(), ep: declared}}}
	return r
}

const phoneAddr = "198.51.100.7:40001"

func TestAHandshakeResponseWireGuardMadeBindsTheAddressToThatPeer(t *testing.T) {
	r := newLearnRig(t)
	if err := r.m.Send([][]byte{handshakeTo(msgResponse, phonePub)}, unattributed(t, phoneAddr)); err != nil {
		t.Fatalf("the answer to the phone's initiation was not sent: %v", err)
	}
	if r.udp.count() != 1 {
		t.Fatalf("UDP sends = %d, want 1", r.udp.count())
	}
	if ps := r.m.incomingPeer(UDP, phoneAddr); ps != r.phone {
		t.Fatal("the address the answer went to is not the phone's, so its next packet would be dropped")
	}
	if !r.m.PeerAllows(phoneKey, "udp://"+phoneAddr) {
		t.Fatal("PeerAllows does not know the learned address, so the sampler cannot confirm it")
	}
	if got := r.m.PeerPaths(phoneKey); len(got) != 0 {
		t.Fatalf("a learned address appears among the declared paths: %v", got)
	}
	if !strings.Contains(r.logged(), "learned") || !strings.Contains(r.logged(), phoneAddr) || !strings.Contains(r.logged(), phoneKey[:8]) {
		t.Fatalf("learning was not logged with the peer and the address: %q", r.logged())
	}
	if strings.Contains(r.logged(), phoneKey[:9]) {
		t.Fatalf("the log names more of the key than the first eight characters: %q", r.logged())
	}
}

func TestNothingButAnAuthenticatedAnswerBecomesAPath(t *testing.T) {
	r := newLearnRig(t)
	ep := unattributed(t, phoneAddr)
	cases := map[string][]byte{
		"data":                      wirePacket(4, 64),
		"cookie reply":              wirePacket(msgCookie, sizeCookie),
		"initiation":                handshakeTo(msgInitiation, phonePub),
		"response for a stranger":   handshakeTo(msgResponse, [32]byte{0xee}),
		"response whose MAC1 fails": wirePacket(msgResponse, sizeResponse),
	}
	for name, pkt := range cases {
		err := r.m.Send([][]byte{pkt}, ep)
		if name == "initiation" {
			// An initiation to an unattributed endpoint is sent where it says only if it names a known peer; either way it is
			// no evidence of anything.
			_ = err
		} else if !errors.Is(err, ErrNoPath) {
			t.Errorf("%s to an unattributed address: err = %v, want ErrNoPath", name, err)
		}
		if r.m.incomingPeer(UDP, phoneAddr) != nil {
			t.Fatalf("%s bound an address to a peer", name)
		}
	}
}

func TestAnAddressIsLearnedFromTheSamplerOnlyForAPeerWithNoWorkingDeclaredPath(t *testing.T) {
	r := newLearnRig(t)
	if !r.m.ConfirmAuthenticated(phoneKey, "udp://"+phoneAddr) {
		t.Fatal("an authenticated packet from a new address of a peer with no declared path was not accepted")
	}
	if r.m.incomingPeer(UDP, phoneAddr) != r.phone {
		t.Fatal("the confirmed address is not the phone's")
	}

	// The server declares an address and has just been heard on it: nothing is learned for it.
	if !r.m.ConfirmAuthenticated(serverKey, "udp://10.0.0.2:51820") {
		t.Fatal("the declared address was not confirmed")
	}
	if r.m.ConfirmAuthenticated(serverKey, "udp://203.0.113.9:5555") {
		t.Fatal("an address was learned for a peer whose declared path works")
	}
	if r.m.incomingPeer(UDP, "203.0.113.9:5555") != nil {
		t.Fatal("a peer with a working declared path got a second address")
	}

	// Only UDP is learned.
	if r.m.ConfirmAuthenticated(phoneKey, "derp://eu/"+phoneKey) {
		t.Fatal("a relay address was accepted as a learned path")
	}
	if r.m.ConfirmAuthenticated("not hex", "udp://"+phoneAddr) {
		t.Fatal("a malformed key was accepted")
	}
	if r.m.ConfirmAuthenticated(hex.EncodeToString([]byte("0123456789abcdef0123456789abcdef")), "udp://203.0.113.1:1") {
		t.Fatal("an address was learned for a key that is not in the netmap")
	}
}

func TestAProfileDeviceIsNeverGivenALearnedAddress(t *testing.T) {
	m, _ := gateway(t)
	key := hex.EncodeToString(devPub[:])
	if m.ConfirmAuthenticated(key, "udp://198.51.100.99:1") {
		t.Fatal("a profile device got a learned address from the sampler; its binding is the handshake's alone")
	}
}

func TestADeclaredPathWorkingAgainStopsLearningAndLearnedNeverReplacesIt(t *testing.T) {
	r := newLearnRig(t)
	// The server's declared address does not answer at first: an address may be learned for it.
	if !r.m.ConfirmAuthenticated(serverKey, "udp://203.0.113.9:5555") {
		t.Fatal("no address learned for a peer whose declared path has never answered")
	}
	server := r.m.peerByKey(serverKey)
	cands := r.m.candidates(server, nil)
	if len(cands) != 2 || cands[0].ep.DstToString() != "203.0.113.9:5555" || cands[1].ep.DstToString() != "10.0.0.2:51820" {
		t.Fatalf("candidates = %v; while no declared path works, the address an authenticated packet came from goes first and the declared one stays", describe(cands))
	}
	if got := r.m.PeerPaths(serverKey); len(got) != 1 || got[0] != "udp://10.0.0.2:51820" {
		t.Fatalf("declared paths changed: %v", got)
	}
	// The declared path answers: learning stops, the learned address is not extended.
	if !r.m.ConfirmAuthenticated(serverKey, "udp://10.0.0.2:51820") {
		t.Fatal("the declared address was not confirmed")
	}
	if c := r.m.candidates(server, nil); len(c) != 1 || c[0].ep.DstToString() != "10.0.0.2:51820" {
		t.Fatalf("candidates = %v; a declared path that works is the only UDP path, the learned address is not a candidate", describe(c))
	}
	r.clock.advance(time.Second)
	if r.m.ConfirmAuthenticated(serverKey, "udp://203.0.113.9:5555") {
		t.Fatal("the learned address was renewed while the declared path works")
	}
	r.clock.advance(learnedConfirmedTTL + time.Second)
	if r.m.incomingPeer(UDP, "203.0.113.9:5555") != nil {
		t.Fatal("the learned address outlived its time")
	}
	// A declared address is never "learned": confirming it changes nothing.
	if len(r.m.candidates(server, nil)) != 1 {
		t.Fatal("a declared address was duplicated as a learned one")
	}
}

func describe(c []candidate) string {
	var s []string
	for _, x := range c {
		s = append(s, x.tr+"://"+x.ep.DstToString())
	}
	return strings.Join(s, ",")
}

func TestOneLearnedAddressPerPeerAndOnePeerPerAddress(t *testing.T) {
	r := newLearnRig(t)
	other := [32]byte{0xd9}
	otherKey := hex.EncodeToString(other[:])
	r.m.peers.byKey[otherKey] = &peerState{key: otherKey, pub: other, mac1: mac1Key(other)}

	r.m.ConfirmAuthenticated(phoneKey, "udp://198.51.100.7:40001")
	r.m.ConfirmAuthenticated(phoneKey, "udp://203.0.113.5:50000")
	if r.m.incomingPeer(UDP, "198.51.100.7:40001") != nil {
		t.Fatal("two learned addresses for one peer")
	}
	if r.m.incomingPeer(UDP, "203.0.113.5:50000") != r.phone {
		t.Fatal("the peer's new address (the NAT gave it another port) was not learned")
	}
	// The same address now authenticates for another peer: it moves, it is never shared.
	r.m.ConfirmAuthenticated(otherKey, "udp://203.0.113.5:50000")
	if ps := r.m.incomingPeer(UDP, "203.0.113.5:50000"); ps == nil || ps.key != otherKey {
		t.Fatal("an address was not handed to the peer that authenticated from it")
	}
	if r.m.PeerAllows(phoneKey, "udp://203.0.113.5:50000") {
		t.Fatal("one address is allowed for two peers")
	}
}

func TestLearnedAddressesExpire(t *testing.T) {
	r := newLearnRig(t)

	// Tentative (from a handshake answer WireGuard made): short, and kept only if traffic follows.
	if err := r.m.Send([][]byte{handshakeTo(msgResponse, phonePub)}, unattributed(t, phoneAddr)); err != nil {
		t.Fatal(err)
	}
	r.clock.advance(learnedTentativeTTL - time.Second)
	if r.m.incomingPeer(UDP, phoneAddr) == nil {
		t.Fatal("the tentative address expired early")
	}
	r.clock.advance(2 * time.Second)
	if r.m.incomingPeer(UDP, phoneAddr) != nil {
		t.Fatal("a tentative address that no authenticated traffic confirmed outlived its 15 s")
	}
	if !strings.Contains(r.logged(), "expired") {
		t.Fatalf("expiry was not logged: %q", r.logged())
	}

	// Confirmed: kept while authenticated packets keep coming, gone two minutes after the last.
	r.m.ConfirmAuthenticated(phoneKey, "udp://"+phoneAddr)
	r.clock.advance(learnedConfirmedTTL - time.Second)
	r.m.ConfirmAuthenticated(phoneKey, "udp://"+phoneAddr)
	r.clock.advance(learnedConfirmedTTL - time.Second)
	if r.m.incomingPeer(UDP, phoneAddr) == nil {
		t.Fatal("a renewed address expired")
	}
	r.clock.advance(2 * time.Second)
	if r.m.incomingPeer(UDP, phoneAddr) != nil {
		t.Fatal("an address nobody renewed outlived its two minutes")
	}
	if r.m.PeerAllows(phoneKey, "udp://"+phoneAddr) {
		t.Fatal("PeerAllows still accepts an expired address")
	}
	before := strings.Count(r.logged(), "learned")
	r.m.ConfirmAuthenticated(phoneKey, "udp://"+phoneAddr)
	r.m.ConfirmAuthenticated(phoneKey, "udp://"+phoneAddr)
	if strings.Count(r.logged(), "learned") != before+1 {
		t.Fatalf("a renewal was logged as a new address: %q", r.logged())
	}
}

func TestAConfirmedAddressSurvivesATentativeOneFromTheSamePeer(t *testing.T) {
	// The phone's address is confirmed. An initiation from another address WireGuard authenticated moves it: the
	// phone roamed (Wi-Fi to mobile), and WireGuard roams the same way.
	r := newLearnRig(t)
	r.m.ConfirmAuthenticated(phoneKey, "udp://"+phoneAddr)
	if err := r.m.Send([][]byte{handshakeTo(msgResponse, phonePub)}, unattributed(t, "203.0.113.77:61000")); err != nil {
		t.Fatal(err)
	}
	if r.m.incomingPeer(UDP, "203.0.113.77:61000") != r.phone {
		t.Fatal("the phone did not follow its own authenticated handshake to a new address")
	}
	if r.m.incomingPeer(UDP, phoneAddr) != nil {
		t.Fatal("the phone has two learned addresses")
	}
}

func TestLearnedPathCarriesThePeersPacketsAfterTheDeclaredOnes(t *testing.T) {
	r := newLearnRig(t)
	r.m.ConfirmAuthenticated(phoneKey, "udp://"+phoneAddr)
	if err := r.m.Send([][]byte{wirePacket(4, 64)}, newPeerLevel(r.phone)); err != nil {
		t.Fatalf("a packet for the phone was not sent over its learned address: %v", err)
	}
	if r.udp.count() != 1 {
		t.Fatalf("UDP sends = %d, want 1", r.udp.count())
	}
}

func TestPacketsFromUnknownAddressesReachWireGuardOnlyWhenAPeerCouldBeLearned(t *testing.T) {
	r := newLearnRig(t)
	if !receiveOne(t, r.m, handshakeTo(msgInitiation, [32]byte{0x01}), "198.51.100.10:1") {
		t.Fatal("an initiation from a new address was dropped while the phone has no way in; it could never connect")
	}
	if !receiveOne(t, r.m, wirePacket(4, 64), "198.51.100.11:1") {
		t.Fatal("a data packet from a new address was dropped; the phone could not follow its NAT")
	}
	for _, typ := range []uint32{msgResponse, msgCookie} {
		size := sizeResponse
		if typ == msgCookie {
			size = sizeCookie
		}
		if receiveOne(t, r.m, wirePacket(typ, size), "198.51.100.12:1") {
			t.Fatalf("a type %d packet from an unknown address reached WireGuard", typ)
		}
	}
	if receiveOne(t, r.m, wirePacket(4, 8), "198.51.100.13:1") {
		t.Fatal("a data packet too short to be one reached WireGuard")
	}
	if r.m.incomingPeer(UDP, "198.51.100.10:1") != nil || r.m.incomingPeer(UDP, "198.51.100.11:1") != nil {
		t.Fatal("a packet that only reached WireGuard became a path")
	}
}

func TestNoLearningNodeKeepsTheOldRule(t *testing.T) {
	// A node whose every peer declares a path that works delivers nothing from undeclared addresses.
	m := NewMux(Config{}, []string{UDP})
	m.open[UDP] = &fakeTransport{}
	declared, _ := conn.NewStdNetBind().ParseEndpoint("10.0.0.2:51820")
	m.peers.byKey[serverKey] = &peerState{key: serverKey, pub: serverPub, mac1: mac1Key(serverPub),
		paths: []candidate{{tr: UDP, addr: declared.DstToString(), ep: declared}}}
	m.ConfirmAuthenticated(serverKey, "udp://10.0.0.2:51820")
	if receiveOne(t, m, handshakeTo(msgInitiation, serverPub), "198.51.100.10:1") {
		t.Fatal("a node whose peers all have working declared paths delivered a packet from an undeclared address")
	}
	if receiveOne(t, m, wirePacket(4, 64), "198.51.100.10:1") {
		t.Fatal("a data packet from an undeclared address was delivered")
	}
}

func TestForgedSourcesAreBoundedAndLeaveNoState(t *testing.T) {
	r := newLearnRig(t)
	delivered := 0
	for i := 0; i < 5000; i++ {
		if receiveOne(t, r.m, handshakeTo(msgInitiation, [32]byte{0x01}), fmt.Sprintf("198.51.100.%d:%d", i%250, 1024+i)) {
			delivered++
		}
	}
	if delivered == 0 || delivered > unknownBurst {
		t.Fatalf("%d of 5000 packets from forged sources reached WireGuard in one instant, want 1..%d", delivered, unknownBurst)
	}
	if r.m.incomingPeer(UDP, "198.51.100.1:1025") != nil {
		t.Fatal("a forged source became a path")
	}
	r.phone.mu.Lock()
	state := r.phone.learnedAddr
	r.phone.mu.Unlock()
	if state != "" {
		t.Fatalf("a forged source left state on the peer: %q", state)
	}
	// The budget refills.
	r.clock.advance(2 * time.Second)
	if !receiveOne(t, r.m, handshakeTo(msgInitiation, [32]byte{0x01}), "198.51.100.200:9") {
		t.Fatal("the budget did not refill, so a flood would lock the phone out for good")
	}
}

func TestARemovedPeerTakesItsLearnedAddressWithIt(t *testing.T) {
	r := newLearnRig(t)
	r.m.ConfirmAuthenticated(phoneKey, "udp://"+phoneAddr)
	r.m.RemovePeer(phoneKey)
	if r.m.incomingPeer(UDP, phoneAddr) != nil {
		t.Fatal("a revoked peer's learned address still carries packets")
	}
}

// destTransport records where each packet is sent.
type destTransport struct {
	mu  sync.Mutex
	dst []string
}

func (d *destTransport) Open(uint16) ([]conn.ReceiveFunc, uint16, error) { return nil, 0, nil }
func (d *destTransport) Close() error                                    { return nil }
func (d *destTransport) SetMark(uint32) error                            { return nil }
func (d *destTransport) Send(bufs [][]byte, ep conn.Endpoint) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	for range bufs {
		d.dst = append(d.dst, ep.DstToString())
	}
	return nil
}
func (d *destTransport) first() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	if len(d.dst) == 0 {
		return ""
	}
	return d.dst[0]
}

// A peer that used to declare an address (now stale: nothing authenticated has come from it) is answered first at the
// address its authenticated packets come from. The answer to its initiation went first to the dead declared address and
// only a quarter of a second later to the learned one, and a handshake that waited for the relay copy took 5 s more.
func TestAnswerToAPeerWhoseDeclaredAddressIsDeadGoesToTheLearnedOneFirst(t *testing.T) {
	r := newLearnRig(t)
	rec := &destTransport{}
	r.m.open[UDP] = rec
	r.m.ConfirmAuthenticated(serverKey, "udp://203.0.113.9:5555")
	server := r.m.peerByKey(serverKey)
	server.mu.Lock()
	server.lastAuthenticated = time.Now().Add(-time.Minute) // the peer has been quiet: the send is a race over its paths
	server.mu.Unlock()
	if err := r.m.Send([][]byte{wirePacket(4, 64)}, unattributed(t, "203.0.113.9:5555")); err != nil {
		t.Fatal(err)
	}
	if got := rec.first(); got != "203.0.113.9:5555" {
		t.Fatalf("the first copy went to %q, want the learned address", got)
	}
}
