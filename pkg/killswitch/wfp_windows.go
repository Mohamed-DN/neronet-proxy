//go:build windows

package killswitch

import (
	"errors"
	"fmt"
	"net/netip"
	"strings"
	"sync"
	"syscall"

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
//
// The calls into the platform are in wfp_native_windows.go, a direct binding of fwpuclnt.dll whose memory
// rule is written at the top of that file. The provider, sublayer and filter keys are those of the earlier
// version (which used github.com/tailscale/wf), so filters left by an older build are found, replaced and
// removed by this one and there is nothing to migrate.

const wfpSessionName = "NeroNet kill switch"

// Fixed identifiers of our objects.
var (
	wfpProviderKey = windows.GUID{Data1: 0x7c1f0e3a, Data2: 0x52b9, Data3: 0x4d6e, Data4: [8]byte{0x9a, 0x41, 0x6e, 0x0d, 0x2b, 0x8f, 0x4c, 0x11}}
	wfpSublayerKey = windows.GUID{Data1: 0x5be2a7d4, Data2: 0x91c0, Data3: 0x4f38, Data4: [8]byte{0xb6, 0x2e, 0x03, 0xd4, 0x7a, 0x9c, 0x1e, 0x21}}
)

const maxSlots = 48

func wfpRuleKey(gen, slot int) windows.GUID {
	return windows.GUID{Data1: 0x3a9d5c70, Data2: 0x18e4, Data3: 0x4b2f,
		Data4: [8]byte{0x8c, 0x63, 0xd1, 0xf0, 0, byte(gen), 0, byte(slot)}}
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
	layer  windows.GUID
	weight uint64
	conds  []*match
	block  bool
}

var wfpLayers = []windows.GUID{layerALEAuthConnectV4, layerALEAuthConnectV6}

func isV6Layer(l windows.GUID) bool { return l == layerALEAuthConnectV6 }

func cond(f windows.GUID, op uint32, v any) *match {
	return &match{Field: f, Op: op, Value: v}
}

// wfpRules is what a plan means in WFP terms, with no engine involved (tested on its own).
func wfpRules(p Plan, appID string, luid uint64, haveLUID bool) []ruleSpec {
	var out []ruleSpec
	permit := func(name string, w uint64, l windows.GUID, c ...*match) {
		out = append(out, ruleSpec{name: name, layer: l, weight: w, conds: c})
	}
	for _, l := range wfpLayers {
		v6 := isV6Layer(l)
		permit("service", weightService, l, cond(fieldALEAppID, matchEqual, appID))
		if haveLUID {
			permit("tunnel interface", weightTunnel, l, cond(fieldIPLocalInterface, matchEqual, luid))
		}
		permit("loopback", weightLoopback, l, cond(fieldFlags, matchFlagsAllSet, conditionFlagIsLoopback))
		if p.DHCP {
			if v6 {
				permit("dhcpv6", weightDHCP, l, cond(fieldIPProtocol, matchEqual, ipProtoUDP),
					cond(fieldIPLocalPort, matchEqual, uint16(546)), cond(fieldIPRemotePort, matchEqual, uint16(547)))
			} else {
				permit("dhcp", weightDHCP, l, cond(fieldIPProtocol, matchEqual, ipProtoUDP),
					cond(fieldIPLocalPort, matchEqual, uint16(68)), cond(fieldIPRemotePort, matchEqual, uint16(67)))
			}
		}
		if p.AllowLAN {
			prefixes := []string{"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16"}
			if v6 {
				prefixes = []string{"fc00::/7", "fe80::/10"}
			}
			for _, pf := range prefixes {
				permit("local network "+pf, weightLAN, l, cond(fieldIPRemoteAddress, matchEqual, netip.MustParsePrefix(pf)))
			}
		}
		for _, e := range []struct {
			proto ipProto
			eps   []netip.AddrPort
		}{{ipProtoUDP, p.UDP}, {ipProtoTCP, p.TCP}} {
			for _, ep := range e.eps {
				if ep.Addr().Is6() != v6 {
					continue
				}
				permit("endpoint "+ep.String(), weightEndpoint, l, cond(fieldIPProtocol, matchEqual, e.proto),
					cond(fieldIPRemoteAddress, matchEqual, ep.Addr()), cond(fieldIPRemotePort, matchEqual, ep.Port()))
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

// WFP is the kill switch on Windows. It implements the same Arm, Disarm and Armed as Switch.
type WFP struct {
	mu    sync.Mutex
	armed bool
}

func open() (*engine, error) {
	e, err := openEngine(wfpSessionName, "Closes the way out of this computer except through the NeroNet tunnel")
	if err != nil {
		return nil, fmt.Errorf("opening the Windows Filtering Platform: %w", err)
	}
	return e, nil
}

func ensureContainer(e *engine) error {
	if err := e.addProvider(wfpProviderKey, wfpSessionName, "NeroNet app", true); err != nil && !isErrno(err, errAlreadyExists) {
		return fmt.Errorf("adding the filter provider: %w", err)
	}
	if err := e.addSublayer(wfpSublayerKey, wfpProviderKey, wfpSessionName, "NeroNet app", true, 0xffff); err != nil && !isErrno(err, errAlreadyExists) {
		return fmt.Errorf("adding the filter sublayer: %w", err)
	}
	return nil
}

// addSet puts one generation of the rules in, in one transaction: all of them or none. errSetLive means the
// first of them already exists (it is the generation in force) and nothing was added.
func addSet(e *engine, gen int, specs []ruleSpec) error {
	if len(specs) > maxSlots {
		return fmt.Errorf("too many kill switch rules (%d)", len(specs))
	}
	if err := ensureContainer(e); err != nil {
		return err
	}
	if err := e.begin(); err != nil {
		return fmt.Errorf("starting a filter transaction: %w", err)
	}
	for i, sp := range specs {
		f := &filter{
			ID: wfpRuleKey(gen, i), Name: "NeroNet kill switch: " + sp.name, Description: "NeroNet app",
			Layer: sp.layer, Sublayer: wfpSublayerKey, Weight: sp.weight, Conditions: sp.conds,
			Action: actionPermit, Persistent: true, Provider: wfpProviderKey,
		}
		if sp.block {
			// A hard block: no permit of another sublayer overrides it.
			f.Action, f.Hard = actionBlock, true
		}
		if err := e.addFilter(f); err != nil {
			e.abort()
			if i == 0 && isErrno(err, errAlreadyExists) {
				return errSetLive
			}
			return fmt.Errorf("adding kill switch rule %q: %w", sp.name, err)
		}
	}
	if err := e.commit(); err != nil {
		e.abort()
		return fmt.Errorf("committing the kill switch rules: %w", err)
	}
	return nil
}

func deleteSet(e *engine, gen int) {
	for i := 0; i < maxSlots; i++ {
		_ = e.deleteFilter(wfpRuleKey(gen, i))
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
	id, err := appID(p.AppPath)
	if err != nil {
		return fmt.Errorf("the service's application id (%s): %w", p.AppPath, err)
	}
	var luid uint64
	haveLUID := false
	if p.Iface != "" {
		// The tunnel's adapter is found by name each time: its identity changes when it is created again.
		luid, haveLUID = luidOf(p.Iface)
	}
	e, err := open()
	if err != nil {
		return err
	}
	defer e.close()
	specs := wfpRules(p, id, luid, haveLUID)
	added := false
	for gen := 0; gen < 2 && !added; gen++ {
		switch err := addSet(e, gen, specs); {
		case err == nil:
			deleteSet(e, 1-gen)
			added = true
		case errors.Is(err, errSetLive):
		default:
			return err
		}
	}
	if !added {
		// Both generations exist (a crash between the two steps): replace the second, then drop the first.
		deleteSet(e, 1)
		if err := addSet(e, 1, specs); err != nil {
			return err
		}
		deleteSet(e, 0)
	}
	s.armed = true
	return nil
}

// Disarm removes every filter of ours. Nothing in force is not an error.
func (s *WFP) Disarm(string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	e, err := open()
	if err != nil {
		return err
	}
	defer e.close()
	deleteSet(e, 0)
	deleteSet(e, 1)
	_ = e.deleteSublayer(wfpSublayerKey)
	_ = e.deleteProvider(wfpProviderKey)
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
