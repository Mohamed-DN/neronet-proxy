// Package mobile is the NeroNet node as an Android app uses it (ADR 0040, Android addendum): a small surface that
// gomobile turns into a Java library. Everything behind it is the shared core of the other apps, pkg/clientcore
// (sign-in by device code, the connection order, the exit choice) and the node agent's own tunnel, pkg/meshnode.
// What is Android's own is only the edge: the interface is made by the app's VpnService, which hands the node its
// file descriptor, and every socket the node opens is first given to VpnService.protect so that it does not go
// into the tunnel it carries.
//
// Only types gomobile can carry cross the boundary: strings, numbers, booleans, errors, and the structs and
// interfaces below. Nothing here holds a secret in what it returns.
package mobile

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode"

	"golang.zx2c4.com/wireguard/tun"

	"github.com/sovereign/proxy/v4/pkg/clientcore"
	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/keystore"
	"github.com/sovereign/proxy/v4/pkg/sockmark"
)

// Protector keeps one socket out of the tunnel. The app implements it with VpnService.protect(fd).
type Protector interface {
	Protect(fd int) bool
}

// Status is everything the screen shows. It carries no token, no key and no grant.
type Status struct {
	// Phase is signed_out, signing_in, enrolling, disconnected, connecting, connected or failed.
	Phase   string
	Message string
	// Failure is why the last connection failed, while Phase is failed: console_unreachable, refused, not_admitted
	// or no_path, empty when the reason is another.
	Failure string
	// UserCode and VerifyURL are what the person is shown while Phase is signing_in: the code, and the address on
	// the console where it is approved (the code is already in it).
	UserCode  string
	VerifyURL string
	// Connected is true when the node runs on a netmap. Unverified says that no other device has answered yet.
	Connected  bool
	Unverified bool
	// Method is how the packets travel: "udp", or "relay" (WireGuard inside TLS to a relay), empty while not connected.
	Method string
	// Overlay is this device's address in the mesh, MeshPrefix the range the interface must carry.
	Overlay    string
	MeshPrefix string
	NodeID     string
	Account    string
	// Exit is the name of the exit chosen ("" for none); ExitStatus is "", waiting, active, answering or not_answering.
	Exit       string
	ExitNodeID string
	ExitStatus string
	// ExitGone: the exit chosen is offered no more, or the tunnel runs without it. ChooseExit("") always clears it then.
	ExitGone bool
}

// Exit is one exit the person may choose.
type Exit struct {
	Name     string
	NodeID   string
	Online   bool
	Selected bool
}

// ExitList is the exits offered, as a list gomobile can carry.
type ExitList struct {
	CanChoose bool
	items     []*Exit
}

// Size is how many exits are offered.
func (l *ExitList) Size() int { return len(l.items) }

// At is the i-th exit.
func (l *ExitList) At(i int) *Exit {
	if i < 0 || i >= len(l.items) {
		return nil
	}
	return l.items[i]
}

// ErrExitChanged is what Start returns when the exit chosen is not the one the interface was set up for. The app
// reads the status again and starts a second time.
var ErrExitChanged = errors.New("the exit choice changed while connecting")

// meshPrefixBits is the prefix length of the mesh's IPv4 range (100.64.0.0/10).
const meshPrefixBits = 10

// Node is the NeroNet node of one installation.
type Node struct {
	core   *clientcore.Core
	tunnel *clientcore.MeshTunnel
	dns    *meshDNS
	cancel context.CancelFunc

	mu   sync.Mutex
	host *hostTUN
}

// NewNode opens (or creates) the installation in stateDir, an app-private directory. controlURL is the console's
// address; controlCA, when not empty, is the PEM of the only CA trusted for it. secret is what the key store's
// encryption key is derived from, kept by the app in the Android Keystore; empty means a random secret kept in the
// state directory (keystore.secret), never the name of the machine. It
// signs nothing in and opens no connection.
func NewNode(stateDir, controlURL, controlCA, deviceName string, secret []byte) (*Node, error) {
	if stateDir == "" || controlURL == "" {
		return nil, errors.New("a state directory and the console's address are required")
	}
	deviceName = cleanDeviceName(deviceName)
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return nil, err
	}
	var caPEM []byte
	caPath := ""
	if strings.TrimSpace(controlCA) != "" {
		caPEM = []byte(controlCA)
		caPath = filepath.Join(stateDir, "control-ca.pem")
		if err := os.WriteFile(caPath, caPEM, 0o600); err != nil {
			return nil, fmt.Errorf("cannot save the console CA: %w", err)
		}
	}
	console, err := clientcore.NewHTTPConsole(controlURL, caPEM)
	if err != nil {
		return nil, err
	}
	var ctl *control.Client
	if len(caPEM) > 0 {
		ctl, err = control.NewClientWithCA(controlURL, caPEM)
		if err != nil {
			return nil, err
		}
	} else {
		ctl = control.NewClient(controlURL)
	}
	store, err := keystore.NewFileKeyStoreWithSecret(filepath.Join(stateDir, "keys"), secret)
	if err != nil {
		return nil, fmt.Errorf("key store: %w", err)
	}
	n := &Node{dns: newMeshDNS()}
	tunnel, err := clientcore.NewMeshTunnel(clientcore.MeshConfig{
		ControlURL: controlURL, ControlCAPath: caPath, StateDir: stateDir,
		DataplaneMode: "tun",
		TUN:           n.nextSession,
		OnNames:       n.dns.Sink,
		// The network is not asked about: the gateway and the Wi-Fi name are not readable by an app, and a
		// remembered method per network is a later slice.
		Network: func() string { return "" },
	})
	if err != nil {
		return nil, err
	}
	core, err := clientcore.New(clientcore.Config{
		Platform: "android", DeviceName: deviceName, Console: console, Enroller: clientcore.ControlEnroller{Client: ctl},
		Tunnel: tunnel, Store: store,
	})
	if err != nil {
		return nil, err
	}
	n.core, n.tunnel = core, tunnel
	ctx, cancel := context.WithCancel(context.Background())
	n.cancel = cancel
	go core.Run(ctx)
	return n, nil
}

// SetProtector installs the way the node keeps its sockets out of the tunnel. It must be set before Start; a node
// started without one on Android would send its own packets into the tunnel they make. nil removes it.
func (n *Node) SetProtector(p Protector) {
	if p == nil {
		sockmark.SetProtector(nil)
		return
	}
	sockmark.SetProtector(func(fd int) bool { return p.Protect(fd) })
}

// SetUnderlyingDNS names the resolvers of the network the phone is on (comma separated addresses), which the node
// uses for its own lookups (the console, the relays) and for every name outside the mesh. Android gives an app no
// resolv.conf, so without it a name cannot be resolved at all. Call it before the first sign-in and again when
// the network changes.
func (n *Node) SetUnderlyingDNS(servers string) {
	var list []string
	for _, s := range strings.Split(servers, ",") {
		if s = strings.TrimSpace(s); s != "" {
			list = append(list, s)
		}
	}
	n.dns.SetUpstream(list)
	installResolver(list)
}

// SignIn asks the console for a code and returns; the wait for approval goes on in the background and shows in
// Status (signing_in with the code and the address, then enrolling, then disconnected: signed in).
func (n *Node) SignIn() error {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	return n.core.SignIn(ctx)
}

// CancelSignIn stops a sign-in that is waiting for approval.
func (n *Node) CancelSignIn() { n.core.CancelSignIn() }

// SignOut ends this device's sign-in at the console and forgets it here. With force it also forgets it here when
// the console cannot be reached.
func (n *Node) SignOut(force bool) error {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	// A tunnel that is down already is not a reason to stay signed in.
	_ = n.Stop()
	return n.core.SignOut(ctx, force)
}

// Status is where the node is now.
func (n *Node) Status() *Status {
	return statusOf(n.core.State())
}

func statusOf(st clientcore.State) *Status {
	s := &Status{
		Phase: string(st.Phase), Message: st.Message, Failure: string(st.Failure), UserCode: st.UserCode, VerifyURL: st.VerifyPath,
		Connected: st.Phase == clientcore.PhaseConnected, Unverified: st.TransportUnverified,
		Overlay: st.Overlay, NodeID: st.NodeID, Account: st.Account,
		Exit: st.Exit, ExitNodeID: st.ExitNodeID, ExitStatus: st.ExitStatus,
		ExitGone: st.ExitGone || st.Phase == clientcore.PhaseConnected && st.ExitStatus == clientcore.ExitWaiting,
	}
	if s.Connected {
		switch st.Method {
		case clientcore.MethodWireGuard:
			s.Method = "udp"
		case clientcore.MethodWireGuardWSS:
			s.Method = "relay"
		}
	}
	if a, err := netip.ParseAddr(st.Overlay); err == nil && a.Is4() {
		s.MeshPrefix = netip.PrefixFrom(a, meshPrefixBits).Masked().String()
	}
	return s
}

// Start brings the node up on the interface the VpnService made. tunFD is the descriptor of that interface
// (ParcelFileDescriptor.detachFd(): the node owns it from here and closes it), mtu its MTU, and fullTunnel says
// whether the interface carries everything (an exit is chosen) or only the mesh. It returns once the node runs on
// a netmap, or with the reason it could not. Whatever the outcome, the descriptor is the node's: the app does not
// close it.
func (n *Node) Start(tunFD int, mtu int, fullTunnel bool) error {
	dev, err := deviceFromFD(tunFD)
	if err != nil {
		return fmt.Errorf("the interface could not be used: %w", err)
	}
	return n.startOn(dev, mtu, fullTunnel)
}

// startOn is Start on a device already made (a test makes one without a VpnService).
func (n *Node) startOn(dev tun.Device, mtu int, fullTunnel bool) error {
	n.mu.Lock()
	old := n.host
	n.host = nil
	n.mu.Unlock()
	if old != nil {
		_ = old.Close()
	}
	host := newHostTUN(dev, mtu, n.dns)
	n.mu.Lock()
	n.host = host
	n.mu.Unlock()
	host.start(func() { n.lost(host) })
	n.dns.maxAnswer.Store(int64(mtu - 28))
	n.dns.SetExit(fullTunnel)

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	if err := n.core.Connect(ctx); err != nil {
		n.drop(host)
		return err
	}
	// The exit is read from the console at every connection, so it may have changed since the interface was set up:
	// an interface that carries only the mesh would let the person's traffic leave beside their exit, and one that
	// carries everything with no exit would black-hole it. Either way the app sets the interface up again.
	if got := n.core.State().ExitNodeID != ""; got != fullTunnel {
		n.drop(host)
		return ErrExitChanged
	}
	return nil
}

// nextSession is how the tunnel gets the device: a session of the interface Start was given.
func (n *Node) nextSession() (tun.Device, error) {
	n.mu.Lock()
	host := n.host
	n.mu.Unlock()
	if host == nil {
		return nil, errors.New("no interface: the VPN is not set up")
	}
	return host.Session()
}

// drop takes the node down and closes the interface.
func (n *Node) drop(host *hostTUN) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	_ = n.core.Disconnect(ctx)
	n.mu.Lock()
	if n.host == host {
		n.host = nil
	}
	n.mu.Unlock()
	_ = host.Close()
}

// lost is told that the interface ended by itself (another VPN app took over, the user turned the VPN off).
func (n *Node) lost(host *hostTUN) {
	n.mu.Lock()
	same := n.host == host
	n.mu.Unlock()
	if same {
		n.drop(host)
	}
}

// Stop takes the node down and closes the interface. It is safe to call when nothing runs.
func (n *Node) Stop() error {
	n.mu.Lock()
	host := n.host
	n.host = nil
	n.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	err := n.core.Disconnect(ctx)
	if host != nil {
		_ = host.Close()
	}
	return err
}

// ListExits asks the console which exits this person may use.
func (n *Node) ListExits() (*ExitList, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	l, err := n.core.ListExits(ctx)
	if err != nil {
		return nil, err
	}
	out := &ExitList{CanChoose: l.CanChoose}
	for _, e := range l.Exits {
		out.items = append(out.items, &Exit{Name: e.Name, NodeID: e.NodeID, Online: e.Online, Selected: l.Selected != nil && l.Selected.NodeID == e.NodeID})
	}
	return out, nil
}

// ChooseExit chooses the exit by name, or none with "". It applies at the next connection: the app sets the
// interface up again for it.
func (n *Node) ChooseExit(name string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	return n.core.ChooseExit(ctx, name)
}

// Close ends the background work. The node is not usable afterwards.
func (n *Node) Close() {
	_ = n.Stop()
	n.cancel()
}

// cleanDeviceName makes the phone's model into a name the console takes (letters, digits, space and . _ ( ) ' -, up
// to 64): a model such as "Pixel 8 Pro" is unchanged, "Foo+ 5G/EU" loses what is not allowed.
func cleanDeviceName(model string) string {
	var b strings.Builder
	for _, r := range model {
		switch {
		case unicode.IsLetter(r) || unicode.IsNumber(r), strings.ContainsRune(" ._()'-", r):
			b.WriteRune(r)
		default:
			b.WriteRune(' ')
		}
	}
	name := strings.Join(strings.Fields(b.String()), " ")
	if r := []rune(name); len(r) > 64 {
		name = strings.TrimSpace(string(r[:64]))
	}
	if name == "" {
		return "Android"
	}
	return name
}
