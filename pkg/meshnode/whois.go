package meshnode

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/netip"
	"os"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"sync"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
)

// Who is calling: the answer a service on this computer gets about an overlay address.
//
// The data plane already proves the device. WireGuard drops a packet whose source its peer does not hold, so a
// packet from 100.64.0.7 comes from the device that has 100.64.0.7, or from the gateway that vouches for it.
// This file tells a local service which device that is and which person it stands for, over a unix socket, as
// newline-delimited JSON. A service sends one line, {"v":1,"cmd":"watch"}, and from then on is sent
//
//	{"v":1,"type":"table","boot":"…","seq":4,"age_ms":120,"stale":false,"devices":[…]}
//	{"v":1,"type":"alive","boot":"…","seq":4,"age_ms":2120,"stale":false}
//
// The table comes whole, at the start and after every change, so a service cannot miss an event and never has to
// put a table together from pieces. An alive line comes every whoisAlive. The rules for the service:
//
//   - an address that is not in the table is nobody;
//   - no line for three times whoisAlive, a closed connection or stale:true means that nothing is known any more;
//   - a device that disappears, or whose person or key changes, loses the connections it has open;
//   - a table replaces the one before it, and seq grows by one with each within one boot.
//
// An address is never given to a second device (console migration 006), so an old answer can be out of date but
// cannot name the wrong device.
const (
	whoisAlive = 2 * time.Second
	// whoisStale is how old the table's last confirmation may be before it is called stale: three heartbeats. The
	// node goes on carrying traffic for longer than that (max_staleness_seconds); whether files may still be served
	// to a person who may have been removed meanwhile is for the service to decide, and this is how it knows.
	whoisStale      = 45 * time.Second
	whoisWriteLimit = 5 * time.Second
	whoisMaxClients = 32
	whoisMaxRequest = 1 << 10
)

// whoisDevice is one device of the table.
type whoisDevice struct {
	Addresses []string `json:"addresses"`
	NodeID    string   `json:"node_id"`
	PublicKey string   `json:"public_key"`
	// Kind says whether there is a person: "person" (PersonID is set) or "none".
	Kind         string `json:"kind"`
	PersonID     string `json:"person_id,omitempty"`
	PersonSource string `json:"person_source,omitempty"`
	Via          string `json:"via,omitempty"`
	Forwards     bool   `json:"forwards,omitempty"`
}

type whoisLine struct {
	V       int           `json:"v"`
	Type    string        `json:"type"`
	Boot    string        `json:"boot,omitempty"`
	Seq     uint64        `json:"seq,omitempty"`
	AgeMS   int64         `json:"age_ms"`
	Stale   bool          `json:"stale"`
	Devices []whoisDevice `json:"devices,omitempty"`
	// Screen is there when the console shares this computer's screen: who may ask for it (ADR 0057).
	Screen *control.SharedScreen `json:"screen,omitempty"`
	Error  string                `json:"error,omitempty"`
}

// whoisState is the table as last published and the way to wait for the next one.
type whoisState struct {
	mu      sync.Mutex
	seq     uint64
	raw     string
	devices []whoisDevice
	// byAddress is the device each address belongs to.
	byAddress map[netip.Addr]string
	screen    *control.SharedScreen
	current   time.Time
	changed   chan struct{}
}

func newWhoisState() *whoisState { return &whoisState{changed: make(chan struct{})} }

// confirm records that the control plane said, just now, that the document applied here is the one it holds. An answer
// alone is not that: a node that hears of a new document and cannot fetch or apply it knows its table is old. Only the
// local clock is used, never the document's: a control plane whose clock runs ahead would make an old table look fresh.
func (w *whoisState) confirm() {
	w.mu.Lock()
	defer w.mu.Unlock()
	now := time.Now()
	if w.current.IsZero() || now.Sub(w.current) > whoisStale {
		// Worth saying at once: until now every caller was refused.
		w.wake()
	}
	w.current = now
}

// publish installs a table and wakes every watcher when it differs from the one before.
func (w *whoisState) publish(devices []whoisDevice, screen *control.SharedScreen) {
	raw, err := json.Marshal([]any{devices, screen})
	if err != nil {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.seq > 0 && string(raw) == w.raw {
		return
	}
	w.seq++
	w.raw, w.devices, w.screen = string(raw), devices, screen
	w.byAddress = make(map[netip.Addr]string, len(devices))
	for _, d := range devices {
		for _, a := range d.Addresses {
			if at, err := netip.ParseAddr(a); err == nil {
				w.byAddress[at] = d.NodeID
			}
		}
	}
	w.wake()
}

// wake makes every watcher look again. Callers hold mu.
func (w *whoisState) wake() {
	close(w.changed)
	w.changed = make(chan struct{})
}

// line is the current table as a line, and the channel that closes when it changes.
func (w *whoisState) line(boot string, now time.Time) (whoisLine, <-chan struct{}) {
	w.mu.Lock()
	defer w.mu.Unlock()
	out := whoisLine{V: 1, Type: "table", Boot: boot, Seq: w.seq, AgeMS: -1, Stale: true, Devices: w.devices, Screen: w.screen}
	if !w.current.IsZero() {
		age := max(now.Sub(w.current), 0)
		out.AgeMS, out.Stale = age.Milliseconds(), age > whoisStale
	}
	return out, w.changed
}

// whoisDevices is the document's identities without what is revoked. A device goes when its own key is revoked and
// when the gateway that vouches for it is. An address that two devices claim belongs to neither.
func whoisDevices(doc *control.NetmapResponse, revoked map[string]uint64) []whoisDevice {
	if doc == nil {
		return nil
	}
	carried := make(map[string]bool, len(doc.Peers))
	for _, p := range doc.Peers {
		if _, gone := revoked[normaliseKey(p.PublicKeyHex)]; !gone {
			carried[p.NodeID] = true
		}
	}
	claims := make(map[string]int)
	devices := make([]whoisDevice, 0, len(doc.Identities))
	for _, id := range doc.Identities {
		key := normaliseKey(id.PublicKeyHex)
		vouches := id.NodeID
		if id.Via != "" {
			vouches = id.Via
		}
		if _, gone := revoked[key]; gone || key == "" || !carried[vouches] {
			continue
		}
		d := whoisDevice{NodeID: id.NodeID, PublicKey: key, Kind: "none", Via: id.Via, Forwards: id.Forwards}
		if id.PersonID != "" {
			d.Kind, d.PersonID, d.PersonSource = "person", id.PersonID, id.PersonSource
		}
		for _, raw := range id.Addresses {
			if addr, err := netip.ParseAddr(raw); err == nil {
				d.Addresses = append(d.Addresses, addr.String())
				claims[addr.String()]++
			}
		}
		devices = append(devices, d)
	}
	kept := devices[:0]
	for _, d := range devices {
		unique := d.Addresses[:0]
		for _, a := range d.Addresses {
			if claims[a] == 1 {
				unique = append(unique, a)
			}
		}
		if d.Addresses = unique; len(unique) > 0 {
			kept = append(kept, d)
		}
	}
	return kept
}

// publishWhois brings the table in line with what the manager holds. Called after every change to it, whether or not
// the data plane took the change: a revoked device stops being somebody at once.
func (m *netmapManager) publishWhois() {
	m.mu.Lock()
	doc, failClosed := m.transportDocument, m.failClosed
	revoked := make(map[string]uint64, len(m.revoked))
	for k, v := range m.revoked {
		revoked[k] = v
	}
	m.mu.Unlock()
	if failClosed {
		doc = nil
	}
	var screen *control.SharedScreen
	if doc != nil {
		screen = doc.Self.SharedScreen
	}
	m.whois.publish(whoisDevices(doc, revoked), screen)
	if m.judgePages != nil {
		m.judgePages()
	}
}

// serveWhois answers on a unix socket until ctx ends. The socket is the access control: only the node's own account
// may open it, and the group and the user (uid, not 0) the operator names, if any. What it tells is who uses the mesh, so it is not for every account of the computer.
func serveWhois(ctx context.Context, state *whoisState, path, group string, uid int) error {
	ln, err := listenWhois(path, group, uid)
	if err != nil {
		return fmt.Errorf("whois socket %s: %w", path, err)
	}
	boot := strconv.FormatInt(time.Now().UnixNano(), 36)
	go func() {
		<-ctx.Done()
		_ = ln.Close()
	}()
	go func() {
		slots := make(chan struct{}, whoisMaxClients)
		for {
			conn, err := ln.Accept()
			if err != nil {
				if ctx.Err() != nil || errors.Is(err, net.ErrClosed) {
					return
				}
				log.Printf("[SOVEREIGN-NODE] Whois socket: %v", err)
				time.Sleep(100 * time.Millisecond)
				continue
			}
			select {
			case slots <- struct{}{}:
				go func() {
					defer func() { <-slots }()
					serveWhoisConn(ctx, state, boot, conn)
				}()
			default:
				_ = conn.Close()
			}
		}
	}()
	return nil
}

func serveWhoisConn(ctx context.Context, state *whoisState, boot string, conn net.Conn) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	defer conn.Close()

	send := func(line whoisLine) error {
		raw, err := json.Marshal(line)
		if err != nil {
			return err
		}
		_ = conn.SetWriteDeadline(time.Now().Add(whoisWriteLimit))
		_, err = conn.Write(append(raw, '\n'))
		return err
	}

	_ = conn.SetReadDeadline(time.Now().Add(whoisWriteLimit))
	in := bufio.NewReaderSize(conn, whoisMaxRequest)
	raw, err := in.ReadSlice('\n')
	var req struct {
		V   int    `json:"v"`
		Cmd string `json:"cmd"`
	}
	if err != nil || json.Unmarshal(raw, &req) != nil || req.V != 1 || req.Cmd != "watch" {
		_ = send(whoisLine{V: 1, Type: "error", AgeMS: -1, Stale: true, Error: `send {"v":1,"cmd":"watch"}`})
		return
	}
	// Nothing more is expected. The read ends when the service goes away, and that ends the watch.
	_ = conn.SetReadDeadline(time.Time{})
	go func() {
		_, _ = in.ReadByte()
		cancel()
	}()

	alive := time.NewTicker(whoisAlive)
	defer alive.Stop()
	// Which table this service has, not what woke the loop: a tick and a change can come together, and a slow reader
	// makes that likely.
	var has uint64
	first := true
	for {
		line, changed := state.line(boot, time.Now())
		if !first && line.Seq == has {
			line.Type, line.Devices, line.Screen = "alive", nil, nil
		}
		if send(line) != nil {
			return
		}
		first, has = false, line.Seq
		select {
		case <-ctx.Done():
			return
		case <-changed:
		case <-alive.C:
		}
	}
}

// listenWhois makes the socket in a directory only this process can enter, gives it its mode and group there, and
// moves it into place. Made in place, it would be open to whatever the umask allows until the mode was set. The move
// also replaces the socket an earlier run left; anything there that is not a socket is not ours to replace.
func listenWhois(path, group string, uid int) (net.Listener, error) {
	if runtime.GOOS == "windows" {
		return nil, errors.New("not available on Windows")
	}
	if !filepath.IsAbs(path) {
		return nil, errors.New("the path must be absolute")
	}
	if info, err := os.Lstat(path); err == nil && info.Mode()&fs.ModeSocket == 0 {
		return nil, errors.New("something that is not a socket is there")
	} else if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	dir, err := os.MkdirTemp(filepath.Dir(path), ".w")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	made := filepath.Join(dir, "s")
	ln, err := net.ListenUnix("unix", &net.UnixAddr{Name: made, Net: "unix"})
	if err != nil {
		return nil, err
	}
	ln.SetUnlinkOnClose(false)
	mode := fs.FileMode(0o600)
	if group != "" {
		mode = 0o660
		err = giveToGroup(made, group)
	}
	if err == nil {
		err = os.Chmod(made, mode)
	}
	if err == nil && uid > 0 {
		err = os.Chown(made, uid, -1) // last: the right to change the mode goes with the file
	}
	if err == nil {
		err = os.Rename(made, path)
	}
	if err != nil {
		_ = ln.Close()
		return nil, err
	}
	return ln, nil
}

func giveToGroup(path, group string) error {
	g, err := user.LookupGroup(group)
	if err != nil {
		if g, err = user.LookupGroupId(group); err != nil {
			return fmt.Errorf("group %q: %w", group, err)
		}
	}
	gid, err := strconv.Atoi(g.Gid)
	if err != nil || hasGroup(path, gid) {
		return err // the sandbox of a service may forbid chown altogether
	}
	return os.Chown(path, -1, gid)
}
