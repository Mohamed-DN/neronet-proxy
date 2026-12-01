package clientcore

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/meshnode"
	"github.com/sovereign/proxy/v4/pkg/transport"
)

// pathFake is a node whose paths work or not as the test says: what a peer's handshake would show of a real one.
type pathFake struct {
	fakeNode
	mu           sync.Mutex
	pin          string
	udpOK        bool
	relayOK      bool
	relayAllowed bool
	peers        int
	hs           time.Time
	probes       int // SetTransport("") calls: the tries of UDP again
	sets         []string
	noDeclare    bool // the node has no address to declare (ADR 0044)
	blankReads   int  // the next Paths() calls report a handshake whose path is not known yet
}

func newPathFake() *pathFake {
	f := &pathFake{udpOK: true, relayOK: true, relayAllowed: true, peers: 1}
	f.ready.Store(true)
	f.hs = time.Now()
	return f
}

// effective is the transport a handshake would complete over now ("" when none would).
func (f *pathFake) effective() string {
	switch f.pin {
	case transport.UDP:
		if f.udpOK {
			return transport.UDP
		}
	case transport.DERP:
		if f.relayOK && f.relayAllowed {
			return transport.DERP
		}
	default:
		if f.udpOK {
			return transport.UDP
		}
		if f.relayOK && f.relayAllowed {
			return transport.DERP
		}
	}
	return ""
}

func (f *pathFake) SetTransport(name string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.pin = name
	f.sets = append(f.sets, name)
	if name == "" {
		f.probes++
	}
	if f.effective() != "" {
		f.hs = time.Now()
	}
	return nil
}

func (f *pathFake) TransportAllowed(name string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return name == transport.UDP || (name == transport.DERP && f.relayAllowed)
}

func (f *pathFake) Paths() []meshnode.PathObservation {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []meshnode.PathObservation
	for i := 0; i < f.peers; i++ {
		o := meshnode.PathObservation{}
		if tr := f.effective(); tr != "" {
			o.LastHandshake, o.ObservedAt, o.Transport = f.hs, f.hs, tr
			if f.blankReads > 0 {
				o.ObservedAt, o.Transport = time.Time{}, ""
			}
		}
		out = append(out, o)
	}
	if f.blankReads > 0 {
		f.blankReads--
	}
	return out
}

func (f *pathFake) DeclaresEndpoints() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return !f.noDeclare
}

func (f *pathFake) set(fn func()) { f.mu.Lock(); fn(); f.mu.Unlock() }

func pathTunnel(t *testing.T, f *pathFake, mutate func(*MeshConfig)) (*MeshTunnel, *meshnode.Options) {
	t.Helper()
	cfg := MeshConfig{
		ControlURL: "https://console.example.com", StateDir: t.TempDir(),
		UDPWait: 150 * time.Millisecond, RetryInitial: 80 * time.Millisecond, RetryMax: 320 * time.Millisecond,
		RetryWindow: 120 * time.Millisecond, UDPStale: 400 * time.Millisecond,
		Network: func() string { return "mac:02:00:00:00:00:01|ssid:Hotel" },
	}
	if mutate != nil {
		mutate(&cfg)
	}
	tun, err := NewMeshTunnel(cfg)
	if err != nil {
		t.Fatal(err)
	}
	tun.declarable = func() bool { return true } // not what this computer's interfaces say
	var got meshnode.Options
	tun.start = func(_ context.Context, o meshnode.Options) (nodeHandle, error) {
		got = o
		f.mu.Lock()
		f.pin = o.Transport
		if f.effective() != "" {
			f.hs = time.Now()
		}
		f.mu.Unlock()
		return f, nil
	}
	tun.poll = 5 * time.Millisecond
	t.Cleanup(func() { _ = tun.Down(context.Background()) })
	return tun, &got
}

func upReq(m Method) UpRequest { return UpRequest{Method: m, Key: testKey()} }

func TestUDPOpenIsProvedAndUsed(t *testing.T) {
	f := newPathFake()
	tun, opts := pathTunnel(t, f, nil)
	if err := tun.Up(context.Background(), upReq(MethodWireGuard)); err != nil {
		t.Fatal(err)
	}
	if opts.Transport != transport.UDP {
		t.Errorf("the node was pinned to %q for the UDP method", opts.Transport)
	}
	if tun.Transport() != "udp" || tun.Unverified() {
		t.Errorf("transport %q unverified %v", tun.Transport(), tun.Unverified())
	}
	if m, ok := tun.RememberedMethod(); !ok || m != MethodWireGuard {
		t.Errorf("remembered %q %v", m, ok)
	}
}

func TestBlockedUDPIsDetectedWithinTheBoundAndTheRelayIsUsed(t *testing.T) {
	f := newPathFake()
	f.set(func() { f.udpOK = false })
	tun, opts := pathTunnel(t, f, nil)
	start := time.Now()
	err := tun.Up(context.Background(), upReq(MethodWireGuard))
	took := time.Since(start)
	if !errors.Is(err, ErrNoHandshake) {
		t.Fatalf("UDP with no handshake was not given up: %v", err)
	}
	if took < 140*time.Millisecond || took > 2*time.Second {
		t.Errorf("UDP was given %s, the bound is 150ms", took)
	}
	if tun.Method() != "" {
		t.Errorf("a method %q is in force after a failed attempt", tun.Method())
	}
	if err := tun.Up(context.Background(), upReq(MethodWireGuardWSS)); err != nil {
		t.Fatal(err)
	}
	if opts.Transport != transport.DERP || tun.Transport() != "wss" {
		t.Errorf("pin %q, transport %q", opts.Transport, tun.Transport())
	}
	if m, ok := tun.RememberedMethod(); ok {
		t.Errorf("the relay was remembered %q before UDP had failed a second time", m)
	}
}

func TestTheRelayIsNotTriedWhenThePolicyDoesNotOfferIt(t *testing.T) {
	f := newPathFake()
	f.set(func() { f.relayAllowed = false })
	tun, _ := pathTunnel(t, f, nil)
	start := time.Now()
	err := tun.Up(context.Background(), upReq(MethodWireGuardWSS))
	if !errors.Is(err, ErrNotAllowed) {
		t.Fatalf("want ErrNotAllowed, got %v", err)
	}
	if time.Since(start) > 100*time.Millisecond {
		t.Error("a path the policy does not offer was waited for")
	}
	if f.stopped.Load() != 1 {
		t.Error("the node was left running")
	}
}

func TestWalkMovesToTheRelayWhenUDPIsBlockedAndNothingRunsWithoutProof(t *testing.T) {
	f := newPathFake()
	f.set(func() { f.udpOK = false })
	tun, _ := pathTunnel(t, f, nil)
	res, err := Walk(context.Background(), Order{Methods: DefaultOrder}, tun.Available, func(ctx context.Context, m Method) error {
		return tun.Up(ctx, upReq(m))
	}, 5*time.Second)
	if err != nil || res.Used != MethodWireGuardWSS {
		t.Fatalf("used %q: %v", res.Used, err)
	}
	if !strings.Contains(res.Failed[MethodWireGuard], "no peer answered") {
		t.Errorf("why UDP failed: %q", res.Failed[MethodWireGuard])
	}
}

func TestNobodyAnsweringOnAnyPathIsNotMistakenForABlockedNetwork(t *testing.T) {
	f := newPathFake()
	f.set(func() { f.udpOK, f.relayOK = false, false })
	tun, _ := pathTunnel(t, f, nil)
	res, err := Walk(context.Background(), Order{Methods: DefaultOrder}, tun.Available, func(ctx context.Context, m Method) error {
		return tun.Up(ctx, upReq(m))
	}, 400*time.Millisecond)
	if !errors.Is(err, ErrNoMethod) || !res.NobodyAnswered() {
		t.Fatalf("err %v, nobody answered %v, failed %v", err, res.NobodyAnswered(), res.Failed)
	}
	// What the core does next: the first method, with no proof asked, and the state says so.
	req := upReq(MethodWireGuard)
	req.Unverified = true
	if err := tun.Up(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	if !tun.Unverified() || tun.Transport() != "udp" {
		t.Errorf("transport %q unverified %v", tun.Transport(), tun.Unverified())
	}
	if _, ok := tun.RememberedMethod(); ok {
		t.Error("a path nobody answered on was remembered")
	}
	// UDP unanswered and the relay not on offer: nothing shows UDP is blocked, so it is nobody answering too.
	policy := WalkResult{Errs: map[Method]error{MethodWireGuard: ErrNoHandshake, MethodWireGuardWSS: ErrNotAllowed}}
	if !policy.NobodyAnswered() {
		t.Error("UDP unanswered with no relay on offer was taken for a blocked network")
	}
	// A refusal alone, or a failure of any other kind, is not.
	if (WalkResult{Errs: map[Method]error{MethodWireGuardWSS: ErrNotAllowed}}).NobodyAnswered() {
		t.Error("a policy refusal alone counted as nobody answering")
	}
	if (WalkResult{Errs: map[Method]error{MethodWireGuard: ErrNoHandshake, MethodWireGuardWSS: errors.New("tls: bad certificate")}}).NobodyAnswered() {
		t.Error("a failure of another kind counted as nobody answering")
	}
}

func TestAnUnverifiedTunnelBecomesVerifiedWhenAPeerAnswersAndUDPIsRemembered(t *testing.T) {
	f := newPathFake()
	f.set(func() { f.udpOK = false })
	tun, _ := pathTunnel(t, f, nil)
	req := upReq(MethodWireGuard)
	req.Unverified = true
	if err := tun.Up(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	if !tun.Unverified() {
		t.Fatal("not unverified at the start")
	}
	f.set(func() { f.udpOK = true; f.hs = time.Now() }) // the peers have learned of this device
	deadline := time.Now().Add(2 * time.Second)
	for tun.Unverified() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if tun.Unverified() {
		t.Fatal("a peer answered and the state still says nobody did")
	}
	if m, ok := tun.RememberedMethod(); !ok || m != MethodWireGuard {
		t.Errorf("remembered %q %v", m, ok)
	}
}

func TestNoPeerMeansNothingToProveAndNothingIsRemembered(t *testing.T) {
	f := newPathFake()
	f.set(func() { f.peers = 0 })
	tun, _ := pathTunnel(t, f, nil)
	if err := tun.Up(context.Background(), upReq(MethodWireGuard)); err != nil {
		t.Fatal(err)
	}
	if !tun.Unverified() {
		t.Error("a tunnel with nobody to talk to said it was proven")
	}
	if _, ok := tun.RememberedMethod(); ok {
		t.Error("remembered a method nothing proved")
	}
}

func TestOnTheRelayUDPIsTriedAgainWithBackoffAndTheTunnelReturnsToIt(t *testing.T) {
	f := newPathFake()
	f.set(func() { f.udpOK = false })
	tun, _ := pathTunnel(t, f, nil)
	if err := tun.Up(context.Background(), upReq(MethodWireGuardWSS)); err != nil {
		t.Fatal(err)
	}
	// UDP stays blocked: the tries keep failing, the tunnel stays on the relay and the tries get farther apart.
	time.Sleep(900 * time.Millisecond)
	f.mu.Lock()
	tries := f.probes
	f.mu.Unlock()
	pin := ""
	for end := time.Now().Add(time.Second); pin != transport.DERP && time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
		f.mu.Lock()
		pin = f.pin
		f.mu.Unlock()
	}
	if tries < 2 {
		t.Fatalf("UDP was tried %d times in 900ms", tries)
	}
	if tries > 6 {
		t.Errorf("%d tries in 900ms: no backoff", tries)
	}
	if pin != transport.DERP || tun.Transport() != "wss" {
		t.Fatalf("a failed try left pin %q, transport %q", pin, tun.Transport())
	}
	if m, ok := tun.RememberedMethod(); !ok || m != MethodWireGuardWSS {
		t.Errorf("after a failed return to UDP the relay should be remembered: %q %v", m, ok)
	}
	// The block is lifted.
	f.set(func() { f.udpOK = true })
	deadline := time.Now().Add(3 * time.Second)
	for tun.Transport() != "udp" && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if tun.Transport() != "udp" || tun.Method() != MethodWireGuard {
		t.Fatalf("the tunnel did not return to UDP: %q", tun.Transport())
	}
	f.mu.Lock()
	pin = f.pin
	f.mu.Unlock()
	if pin != transport.UDP {
		t.Errorf("back on UDP but the node is pinned to %q", pin)
	}
	if m, _ := tun.RememberedMethod(); m != MethodWireGuard {
		t.Errorf("remembered %q after the return", m)
	}
}

func TestOnUDPAQuietPathMovesTheTunnelToTheRelay(t *testing.T) {
	f := newPathFake()
	tun, _ := pathTunnel(t, f, nil)
	if err := tun.Up(context.Background(), upReq(MethodWireGuard)); err != nil {
		t.Fatal(err)
	}
	f.set(func() { f.udpOK = false })
	deadline := time.Now().Add(3 * time.Second)
	for tun.Transport() != "wss" && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if tun.Transport() != "wss" {
		t.Fatalf("the tunnel stayed on a UDP path that went quiet: %q", tun.Transport())
	}
}

func TestAQuietUDPPathWithNoRelayStaysOnUDP(t *testing.T) {
	f := newPathFake()
	f.set(func() { f.relayAllowed = false })
	tun, _ := pathTunnel(t, f, nil)
	if err := tun.Up(context.Background(), upReq(MethodWireGuard)); err != nil {
		t.Fatal(err)
	}
	f.set(func() { f.udpOK = false })
	time.Sleep(900 * time.Millisecond)
	if tun.Transport() != "udp" {
		t.Errorf("moved to %q with no relay on offer", tun.Transport())
	}
}

func TestDownStopsTheSupervisorAndClearsTheTransport(t *testing.T) {
	f := newPathFake()
	f.set(func() { f.udpOK = false })
	tun, _ := pathTunnel(t, f, nil)
	if err := tun.Up(context.Background(), upReq(MethodWireGuardWSS)); err != nil {
		t.Fatal(err)
	}
	_ = tun.Down(context.Background())
	if tun.Transport() != "" || tun.Method() != "" {
		t.Errorf("transport %q method %q after Down", tun.Transport(), tun.Method())
	}
	f.mu.Lock()
	before := f.probes
	f.mu.Unlock()
	time.Sleep(300 * time.Millisecond)
	f.mu.Lock()
	after := f.probes
	f.mu.Unlock()
	if after != before {
		t.Error("the supervisor kept probing after Down")
	}
}

func TestRememberedMethodGoesFirstUnlessTheOrderIsForced(t *testing.T) {
	o := Order{Methods: []Method{MethodWireGuard, MethodWireGuardWSS}}
	if got := o.PreferFirst(MethodWireGuardWSS).Methods; got[0] != MethodWireGuardWSS || got[1] != MethodWireGuard {
		t.Errorf("%v", got)
	}
	if got := o.PreferFirst(MethodWireGuard).Methods; got[0] != MethodWireGuard {
		t.Errorf("%v", got)
	}
	if got := o.PreferFirst(MethodAmneziaWG).Methods; len(got) != 2 || got[0] != MethodWireGuard {
		t.Errorf("a method the order lacks changed it: %v", got)
	}
	forced := Order{Methods: []Method{MethodWireGuard, MethodWireGuardWSS}, Forced: true}
	if got := forced.PreferFirst(MethodWireGuardWSS).Methods; got[0] != MethodWireGuard {
		t.Errorf("a forced order was reordered: %v", got)
	}
	if o.Methods[0] != MethodWireGuard {
		t.Error("the caller's order was changed")
	}
}

func TestMemoryIsPerNetworkHashedAndPrivate(t *testing.T) {
	dir := t.TempDir()
	net := "mac:02:aa:bb:cc:dd:ee|ssid:Cafe Wi-Fi"
	m := newNetMemory(dir, func() string { return net })
	if _, ok := m.Recall(); ok {
		t.Fatal("remembered something before it saw anything")
	}
	if err := m.Remember(MethodWireGuardWSS); err != nil {
		t.Fatal(err)
	}
	if got, ok := m.Recall(); !ok || got != MethodWireGuardWSS {
		t.Fatalf("recall %q %v", got, ok)
	}
	other := newNetMemory(dir, func() string { return "mac:02:11:22:33:44:55|ssid:Home" })
	if _, ok := other.Recall(); ok {
		t.Error("another network got this network's memory")
	}
	raw, err := os.ReadFile(filepath.Join(dir, memoryFile))
	if err != nil {
		t.Fatal(err)
	}
	for _, leak := range []string{"02:aa:bb", "Cafe", "ssid", "mac:"} {
		if strings.Contains(string(raw), leak) {
			t.Errorf("the memory file names the network: found %q in %s", leak, raw)
		}
	}
	// Windows reports 0666 for every file; there the state directory's ACL is the protection (appd restricts it).
	if st, _ := os.Stat(filepath.Join(dir, memoryFile)); runtime.GOOS != "windows" && st.Mode().Perm() != 0o600 {
		t.Errorf("mode %v", st.Mode().Perm())
	}
	// Another installation (another salt) hashes the same network to another name.
	dir2 := t.TempDir()
	m2 := newNetMemory(dir2, func() string { return net })
	_ = m2.Remember(MethodWireGuardWSS)
	raw2, _ := os.ReadFile(filepath.Join(dir2, memoryFile))
	var d1, d2 memoryDoc
	if err := json.Unmarshal(raw, &d1); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw2, &d2); err != nil {
		t.Fatal(err)
	}
	for k := range d1.Networks {
		if _, same := d2.Networks[k]; same {
			t.Error("two installations name the same network the same way")
		}
	}
	// A machine that cannot say where it is remembers nothing.
	nowhere := newNetMemory(dir, func() string { return "" })
	if _, ok := nowhere.Recall(); ok {
		t.Error("recalled for an unknown network")
	}
	before, _ := os.ReadFile(filepath.Join(dir, memoryFile))
	_ = nowhere.Remember(MethodWireGuard)
	after, _ := os.ReadFile(filepath.Join(dir, memoryFile))
	if string(before) != string(after) {
		t.Error("an unknown network was written")
	}
	if err := m.Remember(MethodAmneziaWG); err == nil {
		t.Error("a method that carries nothing was remembered")
	}
}

func TestMemoryForgetsTheOldestNetworkAtTheCap(t *testing.T) {
	dir := t.TempDir()
	cur := ""
	clock := time.Unix(1_000_000, 0)
	m := newNetMemory(dir, func() string { return cur })
	m.now = func() time.Time { return clock }
	for i := 0; i < memoryMax+3; i++ {
		cur = "ip:192.0.2." + strconv.Itoa(i)
		clock = clock.Add(time.Minute)
		if err := m.Remember(MethodWireGuard); err != nil {
			t.Fatal(err)
		}
	}
	raw, _ := os.ReadFile(filepath.Join(dir, memoryFile))
	var d memoryDoc
	if err := json.Unmarshal(raw, &d); err != nil {
		t.Fatal(err)
	}
	if len(d.Networks) != memoryMax {
		t.Errorf("%d networks kept, cap %d", len(d.Networks), memoryMax)
	}
	cur = "ip:192.0.2.0"
	if _, ok := m.Recall(); ok {
		t.Error("the oldest network was kept")
	}
	cur = "ip:192.0.2." + strconv.Itoa(memoryMax+2)
	if _, ok := m.Recall(); !ok {
		t.Error("the newest network was forgotten")
	}
}

func TestNetworkIdentityFromTheKernelTables(t *testing.T) {
	route := "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n" +
		"eth0\t00000000\t0100000A\t0003\t0\t0\t100\t00000000\t0\t0\t0\n" +
		"eth0\t0000000A\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0\n" +
		"wlan0\t00000000\t0101A8C0\t0003\t0\t0\t600\t00000000\t0\t0\t0\n"
	iface, gw := parseDefaultGateway(route)
	if iface != "eth0" || gw != "10.0.0.1" {
		t.Fatalf("default route: %q %q", iface, gw)
	}
	arp := "IP address       HW type     Flags       HW address            Mask     Device\n" +
		"10.0.0.1         0x1         0x2         02:42:ac:11:00:01     *        eth0\n" +
		"10.0.0.7         0x1         0x2         00:00:00:00:00:00     *        eth0\n"
	if mac := parseARPMAC(arp, "10.0.0.1"); mac != "02:42:ac:11:00:01" {
		t.Errorf("mac %q", mac)
	}
	if mac := parseARPMAC(arp, "10.0.0.7"); mac != "" {
		t.Errorf("an unresolved neighbour gave %q", mac)
	}
	if id := describeNetwork(route, arp, " Hotel \n"); id != "mac:02:42:ac:11:00:01|ssid:Hotel" {
		t.Errorf("id %q", id)
	}
	if id := describeNetwork(route, "", ""); id != "ip:10.0.0.1|ssid:" {
		t.Errorf("without the neighbour table: %q", id)
	}
	if id := describeNetwork("Iface\tDestination\n", arp, "x"); id != "" {
		t.Errorf("no default route gave %q", id)
	}
}
