package clientcore

import (
	"context"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/sovereign/proxy/v4/pkg/killswitch"
	"github.com/sovereign/proxy/v4/pkg/sockmark"
)

// KillSwitchMode is what the person chose about the kill switch.
type KillSwitchMode string

const (
	// KillSwitchModeAuto (the default) arms it while connected through a full-tunnel exit, and only then.
	KillSwitchModeAuto KillSwitchMode = "auto"
	// KillSwitchModeOn arms it while connected; a deliberate disconnect takes it away.
	KillSwitchModeOn KillSwitchMode = "on"
	// KillSwitchModeLockdown arms it now and keeps it armed after a disconnect, with nothing connected and
	// across restarts of the service, until the person turns it off: nothing but the tunnel, the
	// service itself and the listed exceptions leaves the machine.
	KillSwitchModeLockdown KillSwitchMode = "lockdown"
	// KillSwitchModeOff never arms it.
	KillSwitchModeOff KillSwitchMode = "off"
)

func validKillSwitchMode(m KillSwitchMode) bool {
	switch m {
	case KillSwitchModeAuto, KillSwitchModeOn, KillSwitchModeLockdown, KillSwitchModeOff:
		return true
	}
	return false
}

// killSwitchTable is the nft table of the app, apart from the one cmd/neronet-linux uses.
const killSwitchTable = "neronet-app"

// KillSwitchControl is what a Tunnel with a kill switch also offers.
type KillSwitchControl interface {
	SetKillSwitchMode(KillSwitchMode) error
	KillSwitchMode() KillSwitchMode
}

type switcher interface {
	Arm(killswitch.Plan) error
	Disarm(table string) error
	Armed(table string) bool
}

// ksController decides, from the person's mode and what the tunnel is doing, whether the ruleset is in
// place, and puts it there or takes it away. The exceptions are documented in the plan it builds:
// loopback, the tunnel interface, the service's marked packets (the transport to the peers and the control
// plane), DHCP, and the local network only when the person allows it.
type ksController struct {
	sw   switcher
	file string

	mu         sync.Mutex
	mode       KillSwitchMode
	connected  bool
	fullTunnel bool
	allowLAN   bool
}

func newKSController(sw switcher, stateDir string) *ksController {
	k := &ksController{sw: sw, file: filepath.Join(stateDir, "killswitch-mode"), mode: KillSwitchModeAuto}
	if b, err := os.ReadFile(k.file); err == nil {
		if m := KillSwitchMode(strings.TrimSpace(string(b))); validKillSwitchMode(m) {
			k.mode = m
		}
	}
	return k
}

// Mode is the mode the person chose.
func (k *ksController) Mode() KillSwitchMode {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.mode
}

// SetMode stores the mode and applies it. An invalid mode changes nothing.
func (k *ksController) SetMode(m KillSwitchMode) error {
	if !validKillSwitchMode(m) {
		return fmt.Errorf("a kill switch mode is auto, on, lockdown or off, not %q", m)
	}
	k.mu.Lock()
	defer k.mu.Unlock()
	prev := k.mode
	k.mode = m
	if err := k.evaluate(); err != nil {
		k.mode = prev
		return err
	}
	if err := os.MkdirAll(filepath.Dir(k.file), 0o700); err != nil {
		return err
	}
	tmp := k.file + ".tmp"
	if err := os.WriteFile(tmp, []byte(m), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, k.file)
}

// SetTunnel tells the controller whether the tunnel is up and whether it carries all traffic (a
// full-tunnel exit), and applies the result.
func (k *ksController) SetTunnel(connected, fullTunnel bool) error {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.connected, k.fullTunnel = connected, fullTunnel
	return k.evaluate()
}

// SetAllowLAN allows traffic to the local network out while the switch is armed.
func (k *ksController) SetAllowLAN(allow bool) {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.allowLAN = allow
	_ = k.evaluate()
}

// Restore applies the stored mode at the start of the service, with nothing connected: lockdown is put
// back, and a table that an earlier run left behind for any other mode is removed.
func (k *ksController) Restore() error { return k.SetTunnel(false, false) }

func (k *ksController) want() bool {
	switch k.mode {
	case KillSwitchModeLockdown:
		return true
	case KillSwitchModeOn:
		return k.connected
	case KillSwitchModeAuto:
		return k.connected && k.fullTunnel
	}
	return false
}

func (k *ksController) evaluate() error {
	if !k.want() {
		return k.sw.Disarm(killSwitchTable)
	}
	mark := sockmark.ServiceMark
	exe, _ := os.Executable()
	return k.sw.Arm(killswitch.Plan{
		Table: killSwitchTable, Iface: tunInterface, Mark: &mark, DHCP: true, AllowLAN: k.allowLAN,
		// Windows has no packet mark: the service is told apart by its program. macOS has none either: pf
		// tells it by the group the service runs under.
		AppPath: exe, Group: killswitch.ServiceGroup,
	})
}

// State is what the person is told: off, armed with a tunnel behind it, or blocking (armed and no tunnel).
func (k *ksController) State() KillSwitchState {
	k.mu.Lock()
	defer k.mu.Unlock()
	if !k.sw.Armed(killSwitchTable) {
		return KillSwitchOff
	}
	if k.connected {
		return KillSwitchArmed
	}
	return KillSwitchBlocking
}

// MarkServiceSockets makes every socket this process opens from now on carry sockmark.ServiceMark, its own
// name lookups included, so that the kill switch can tell the service's traffic from everybody else's. The
// service calls it once, first, in the whole-computer mode.
func MarkServiceSockets() {
	sockmark.Set(sockmark.ServiceMark)
	net.DefaultResolver = &net.Resolver{
		PreferGo: true,
		Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
			return sockmark.Dialer().DialContext(ctx, network, address)
		},
	}
}
