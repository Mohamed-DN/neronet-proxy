//go:build windows

package killswitch

import (
	"errors"
	"fmt"
	"net/netip"
	"runtime"
	"runtime/debug"
	"strings"
	"sync"
	"syscall"

	"github.com/tailscale/wf"
	"golang.org/x/sys/windows"
	"golang.zx2c4.com/wireguard/windows/tunnel/winipcfg"
)

// The kill switch on Windows is a set of Windows Filtering Platform filters at the outbound connect layers
// (ALE_AUTH_CONNECT, IPv4 and IPv6): everything is blocked except the service's own traffic (matched by the
// application id of its executable), loopback, the tunnel's interface, DHCP and, when the person allows it,
// the local network. Like the nftables ruleset it filters output only.
//
// The filters are persistent, for every mode: they stay across a crash of the service and a reboot until
// the service (or `neronet-appd uninstall`) removes them, as the nftables table does across a crash of the
// service on Linux. A killed service therefore leaves the way out closed, not open, and the next start
// applies the stored mode (a mode other than lockdown removes them).
//
// The filters have fixed keys (below), two generations of each. A change adds the new generation first and
// removes the old one second, so there is no instant without a block; for that instant the two generations'
// permits are both in force, which is more permissive than either alone and never open.

const wfpSessionName = "NeroNet kill switch"

// Fixed identifiers of our objects.
var (
	wfpProviderKey = windows.GUID{Data1: 0x7c1f0e3a, Data2: 0x52b9, Data3: 0x4d6e, Data4: [8]byte{0x9a, 0x41, 0x6e, 0x0d, 0x2b, 0x8f, 0x4c, 0x11}}
	wfpSublayerKey = windows.GUID{Data1: 0x5be2a7d4, Data2: 0x91c0, Data3: 0x4f38, Data4: [8]byte{0xb6, 0x2e, 0x03, 0xd4, 0x7a, 0x9c, 0x1e, 0x21}}
)

const maxSlots = 48

func wfpRuleKey(gen, slot int) wf.RuleID {
	return wf.RuleID(windows.GUID{Data1: 0x3a9d5c70, Data2: 0x18e4, Data3: 0x4b2f,
		Data4: [8]byte{0x8c, 0x63, 0xd1, 0xf0, 0, byte(gen), 0, byte(slot)}})
}

// Weights inside the sublayer: the higher is looked at first; the block is last.
const (
	weightBlock    = 1
	weightLAN      = 20
	weightEndpoint = 25
	weightDHCP     = 30
	weightLoopback = 40
	weightTunnel   = 50
	weightService  = 60
)

type ruleSpec struct {
	name   string
	layer  wf.LayerID
	weight uint64
	conds  []*wf.Match
	block  bool
}

var wfpLayers = []wf.LayerID{wf.LayerALEAuthConnectV4, wf.LayerALEAuthConnectV6}

func isV6Layer(l wf.LayerID) bool { return l == wf.LayerALEAuthConnectV6 }

func cond(f wf.FieldID, op wf.MatchType, v any) *wf.Match {
	return &wf.Match{Field: f, Op: op, Value: v}
}

// wfpRules is what a plan means in WFP terms, with no engine involved (tested on its own).
func wfpRules(p Plan, appID string, luid uint64, haveLUID bool) []ruleSpec {
	var out []ruleSpec
	permit := func(name string, w uint64, l wf.LayerID, c ...*wf.Match) {
		out = append(out, ruleSpec{name: name, layer: l, weight: w, conds: c})
	}
	for _, l := range wfpLayers {
		v6 := isV6Layer(l)
		permit("service", weightService, l, cond(wf.FieldALEAppID, wf.MatchTypeEqual, appID))
		if haveLUID {
			permit("tunnel interface", weightTunnel, l, cond(wf.FieldIPLocalInterface, wf.MatchTypeEqual, luid))
		}
		permit("loopback", weightLoopback, l, cond(wf.FieldFlags, wf.MatchTypeFlagsAllSet, wf.ConditionFlagIsLoopback))
		if p.DHCP {
			if v6 {
				permit("dhcpv6", weightDHCP, l, cond(wf.FieldIPProtocol, wf.MatchTypeEqual, wf.IPProtoUDP),
					cond(wf.FieldIPLocalPort, wf.MatchTypeEqual, uint16(546)), cond(wf.FieldIPRemotePort, wf.MatchTypeEqual, uint16(547)))
			} else {
				permit("dhcp", weightDHCP, l, cond(wf.FieldIPProtocol, wf.MatchTypeEqual, wf.IPProtoUDP),
					cond(wf.FieldIPLocalPort, wf.MatchTypeEqual, uint16(68)), cond(wf.FieldIPRemotePort, wf.MatchTypeEqual, uint16(67)))
			}
		}
		if p.AllowLAN {
			prefixes := []string{"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16"}
			if v6 {
				prefixes = []string{"fc00::/7", "fe80::/10"}
			}
			for _, pf := range prefixes {
				permit("local network "+pf, weightLAN, l, cond(wf.FieldIPRemoteAddress, wf.MatchTypeEqual, netip.MustParsePrefix(pf)))
			}
		}
		for _, e := range []struct {
			proto wf.IPProto
			eps   []netip.AddrPort
		}{{wf.IPProtoUDP, p.UDP}, {wf.IPProtoTCP, p.TCP}} {
			for _, ep := range e.eps {
				if ep.Addr().Is6() != v6 {
					continue
				}
				permit("endpoint "+ep.String(), weightEndpoint, l, cond(wf.FieldIPProtocol, wf.MatchTypeEqual, e.proto),
					cond(wf.FieldIPRemoteAddress, wf.MatchTypeEqual, ep.Addr()), cond(wf.FieldIPRemotePort, wf.MatchTypeEqual, ep.Port()))
			}
		}
		out = append(out, ruleSpec{name: "block everything else", layer: l, weight: weightBlock, block: true})
	}
	return out
}

const errAlreadyExists = syscall.Errno(0x80320009) // FWP_E_ALREADY_EXISTS

var errSetLive = errors.New("this generation of the filters is in force")

func isErrno(err error, e syscall.Errno) bool {
	var got syscall.Errno
	return errors.As(err, &got) && got == e
}

// quietGC makes the garbage collector idle until the returned function is called. The wf package builds its
// WFP structures in memory it allocates outside the Go heap and fills them with plain assignments of
// structures that hold pointers; it relies on the compiler directive //go:notinheap (Tailscale's own Go
// toolchain honours it) to leave out the write barrier. The standard toolchain does not, so a collection
// that is marking while such an assignment runs ends the process with "bulkBarrierPreWrite: unaligned
// arguments" (seen on the runner, once in four runs). Finishing a collection first and forbidding the next
// one for the few milliseconds the calls take keeps the barrier off.
func quietGC() func() {
	old := debug.SetGCPercent(-1)
	runtime.GC()
	return func() { debug.SetGCPercent(old) }
}

// WFP is the kill switch on Windows. It implements the same Arm, Disarm and Armed as Switch.
type WFP struct {
	mu    sync.Mutex
	armed bool
}

func open() (*wf.Session, error) {
	sess, err := wf.New(&wf.Options{Name: wfpSessionName, Description: "Closes the way out of this computer except through the NeroNet tunnel"})
	if err != nil {
		return nil, fmt.Errorf("opening the Windows Filtering Platform: %w", err)
	}
	return sess, nil
}

func ensureContainer(sess *wf.Session) error {
	if err := sess.AddProvider(&wf.Provider{ID: wf.ProviderID(wfpProviderKey), Name: wfpSessionName, Description: "NeroNet app", Persistent: true}); err != nil && !isErrno(err, errAlreadyExists) {
		return fmt.Errorf("adding the filter provider: %w", err)
	}
	if err := sess.AddSublayer(&wf.Sublayer{ID: wf.SublayerID(wfpSublayerKey), Name: wfpSessionName, Description: "NeroNet app", Persistent: true,
		Provider: wf.ProviderID(wfpProviderKey), Weight: 0xffff}); err != nil && !isErrno(err, errAlreadyExists) {
		return fmt.Errorf("adding the filter sublayer: %w", err)
	}
	return nil
}

// addSet puts one generation of the rules in. errSetLive means the first of them already exists (it is the
// generation in force) and nothing was added.
func addSet(sess *wf.Session, gen int, specs []ruleSpec) error {
	if len(specs) > maxSlots {
		return fmt.Errorf("too many kill switch rules (%d)", len(specs))
	}
	if err := ensureContainer(sess); err != nil {
		return err
	}
	for i, sp := range specs {
		r := &wf.Rule{
			ID: wfpRuleKey(gen, i), Name: "NeroNet kill switch: " + sp.name, Description: "NeroNet app",
			Layer: sp.layer, Sublayer: wf.SublayerID(wfpSublayerKey), Weight: sp.weight, Conditions: sp.conds,
			Action: wf.ActionPermit, Persistent: true, Provider: wf.ProviderID(wfpProviderKey),
		}
		if sp.block {
			// A hard block: no permit of another sublayer overrides it.
			r.Action, r.HardAction = wf.ActionBlock, true
		}
		if err := sess.AddRule(r); err != nil {
			if i == 0 && isErrno(err, errAlreadyExists) {
				return errSetLive
			}
			for j := 0; j < i; j++ {
				_ = sess.DeleteRule(wfpRuleKey(gen, j))
			}
			return fmt.Errorf("adding kill switch rule %q: %w", sp.name, err)
		}
	}
	return nil
}

func deleteSet(sess *wf.Session, gen int) {
	for i := 0; i < maxSlots; i++ {
		_ = sess.DeleteRule(wfpRuleKey(gen, i))
	}
}

// luidOf finds an adapter by its name.
func luidOf(alias string) (uint64, bool) {
	list, err := winipcfg.GetAdaptersAddresses(windows.AF_UNSPEC, winipcfg.GAAFlagIncludeAllInterfaces)
	if err != nil {
		return 0, false
	}
	for _, a := range list {
		if strings.EqualFold(a.FriendlyName(), alias) {
			return uint64(a.LUID), true
		}
	}
	return 0, false
}

// Arm installs the filters for p, replacing the ones in force without a gap.
func (s *WFP) Arm(p Plan) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if p.AppPath == "" {
		return errors.New("the kill switch needs the service's own program to exempt it")
	}
	defer quietGC()()
	appID, err := wf.AppID(p.AppPath)
	if err != nil {
		return fmt.Errorf("the service's application id (%s): %w", p.AppPath, err)
	}
	var luid uint64
	haveLUID := false
	if p.Iface != "" {
		// The tunnel's adapter is found by name each time: its identity changes when it is created again.
		luid, haveLUID = luidOf(p.Iface)
	}
	sess, err := open()
	if err != nil {
		return err
	}
	defer sess.Close()
	specs := wfpRules(p, appID, luid, haveLUID)
	added := false
	for gen := 0; gen < 2 && !added; gen++ {
		switch err := addSet(sess, gen, specs); {
		case err == nil:
			deleteSet(sess, 1-gen)
			added = true
		case errors.Is(err, errSetLive):
		default:
			return err
		}
	}
	if !added {
		// Both generations exist (a crash between the two steps): replace the second, then drop the first.
		deleteSet(sess, 1)
		if err := addSet(sess, 1, specs); err != nil {
			return err
		}
		deleteSet(sess, 0)
	}
	s.armed = true
	return nil
}

// Disarm removes every filter of ours. Nothing in force is not an error.
func (s *WFP) Disarm(string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	defer quietGC()()
	sess, err := open()
	if err != nil {
		return err
	}
	defer sess.Close()
	deleteSet(sess, 0)
	deleteSet(sess, 1)
	_ = sess.DeleteSublayer(wf.SublayerID(wfpSublayerKey))
	_ = sess.DeleteProvider(wf.ProviderID(wfpProviderKey))
	s.armed = false
	return nil
}

// Armed says whether this process has put the filters in and not taken them away. The service always
// applies its stored mode at start (Restore), so after that the answer is the truth.
func (s *WFP) Armed(string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.armed
}
