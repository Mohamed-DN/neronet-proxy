package meshnode

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
	"github.com/sovereign/proxy/v4/pkg/door"
)

// The https door (ADR 0064), the node's side. The door is another process with an account of its own. The node writes it
// the list of pages, decides who may open each, and brings it the connections of those.

// HTTPSDoorCapability tells the control plane that this node has a door.
const HTTPSDoorCapability = "https-door-v1"

// doorway holds what the node knows of its door. Nil on a node without one.
type doorway struct {
	// socket is where the door takes connections, list the file it reads its pages from.
	socket, list string
	policy       *acl.NetstackFilter
	whois        *whoisState
	// offers says whether an address is a thing of the home network that this machine agreed to open. Nil is none.
	offers func(netip.AddrPort) bool
	// programs are those of this machine that whoever runs it lets have a page (LANOwn). One that listens to nobody else
	// often asks for no password.
	programs []netip.AddrPort

	mu      sync.Mutex
	written []byte
	pages   []string          // ids of the document
	left    map[string]string // those of them that the door never hears of, and the state they have
}

// maxDoorPages is as many as a node reports on.
const maxDoorPages = 256

func newDoorway(socket, list string, policy *acl.NetstackFilter, whois *whoisState) (*doorway, error) {
	if socket == "" && list == "" {
		return nil, nil
	}
	if !filepath.IsAbs(socket) || !filepath.IsAbs(list) {
		return nil, errors.New("the door needs both -door-socket and -door-services, with absolute paths")
	}
	return &doorway{socket: socket, list: list, policy: policy, whois: whois}, nil
}

// may asks the policy of this node about the program behind a page. A device that is nobody, because its key was revoked or
// the gateway in front of it is gone, opens none.
func (w *doorway) may(from netip.Addr, page dataplane.ServiceAddress) bool {
	return w.whois.device(from) != "" && w.policy.PortCanBeOpenedBy(from.AsSlice(), acl.ProtocolTCP, page.Node.Port())
}

func (w *doorway) bring(ctx context.Context, from netip.Addr, page string) (net.Conn, error) {
	device := w.whois.device(from)
	if device == "" {
		return nil, errors.New("nobody has this address")
	}
	line, err := json.Marshal(door.Visit{Service: page, Device: device, From: from})
	if err != nil {
		return nil, err
	}
	c, err := (&net.Dialer{}).DialContext(ctx, "unix", w.socket)
	if err != nil {
		return nil, err
	}
	_ = c.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if _, err := c.Write(append(line, '\n')); err != nil {
		_ = c.Close()
		return nil, err
	}
	_ = c.SetWriteDeadline(time.Time{})
	return c, nil
}

// device is the id of the device that has an address, or nothing.
func (w *whoisState) device(at netip.Addr) string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.byAddress[at]
}

// write gives the door its pages. A list that did not change is not written again.
//
// The control plane chooses among what this machine offers, as it does for the ports of the home network: what is neither a
// program that was named here nor a thing offered is left out, whatever the document says.
func (w *doorway) write(pages []control.DoorPage) error {
	list, ids := make([]door.Service, 0, len(pages)), make([]string, 0, len(pages))
	left := map[string]string{}
	for _, p := range pages[:min(len(pages), maxDoorPages)] {
		ids = append(ids, p.ID)
		if p.Unsigned { // the list of the owner says so in the log
			left[p.ID] = "unsigned"
			continue
		}
		at, err := netip.ParseAddrPort(p.Address)
		if err != nil {
			log.Printf("[SOVEREIGN-NODE] Door: %s has no usable address: %v", p.Name, err)
			left[p.ID] = door.Refused
			continue
		}
		if !slices.Contains(w.programs, at) && (w.offers == nil || !w.offers(at)) {
			log.Printf("[SOVEREIGN-NODE] Door: %s leads to %s, which this node does not offer, not opened", p.Name, at)
			left[p.ID] = door.Refused
			continue
		}
		list = append(list, door.Service{ID: p.ID, Name: p.Name, OtherOrigins: p.OtherOrigins,
			Target: door.Target{Scheme: p.Scheme, Address: at, Keys: p.Keys}})
	}
	raw, err := json.MarshalIndent(list, "", " ")
	if err != nil {
		return err
	}
	w.mu.Lock()
	w.pages, w.left = ids, left
	w.mu.Unlock()
	if bytes.Equal(raw, w.written) {
		return nil
	}
	// In one step, so that the door never reads half of it. Its group reads it, as it shares the directory.
	made, err := os.CreateTemp(filepath.Dir(w.list), ".pages")
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(made.Name()) }()
	_, err = made.Write(append(raw, '\n'))
	if err = errors.Join(err, made.Chmod(0o640), made.Close()); err != nil {
		return err
	}
	if err := os.Rename(made.Name(), w.list); err != nil {
		return err
	}
	w.written = raw
	return nil
}

// states asks the door how its pages are doing. Only those of the list count, whatever it says.
func (w *doorway) states() []control.DoorPageState {
	w.mu.Lock()
	ids, left := w.pages, w.left
	w.mu.Unlock()
	if len(ids) == 0 {
		return nil
	}
	said, err := w.ask()
	out := make([]control.DoorPageState, 0, len(ids))
	for _, id := range ids {
		if state := left[id]; state != "" {
			out = append(out, control.DoorPageState{ID: id, State: state})
		} else if err != nil {
			out = append(out, control.DoorPageState{ID: id, State: "door_closed"})
		} else if i := slices.IndexFunc(said, func(s door.State) bool { return s.ID == id }); i >= 0 {
			if s, ok := plausible(said[i]); ok {
				out = append(out, s)
			}
		}
	}
	return out
}

// plausible passes on what a door can say and nothing else: the control plane refuses a heartbeat with anything more in it,
// and the door reads what strangers send.
func plausible(s door.State) (control.DoorPageState, bool) {
	out := control.DoorPageState{ID: s.ID, State: s.State}
	switch s.State {
	case door.Answers, door.NoAnswer, door.Refused, door.NoCertificate:
	case door.OtherKey:
		if door.IsKey(s.Key) {
			out.Key = s.Key
		}
	default:
		return control.DoorPageState{}, false
	}
	return out, true
}

func (w *doorway) ask() ([]door.State, error) {
	c, err := net.DialTimeout("unix", w.socket, time.Second)
	if err != nil {
		return nil, err
	}
	defer func() { _ = c.Close() }()
	_ = c.SetDeadline(time.Now().Add(time.Second))
	if _, err := c.Write([]byte(`{"states":true}` + "\n")); err != nil {
		return nil, err
	}
	var said []door.State
	err = json.NewDecoder(io.LimitReader(c, 1<<20)).Decode(&said)
	return said, err
}

// installPages tells the door what it serves. Callers hold applyMu.
func (m *netmapManager) installPages(doc *control.NetmapResponse) {
	if m.door == nil {
		return
	}
	var pages []control.DoorPage
	if doc != nil {
		pages = doc.Self.DoorPages
	}
	if err := m.door.write(pages); err != nil {
		log.Printf("[SOVEREIGN-NODE] Door: its list of pages could not be written: %v", err)
	}
}

// UseDoor opens the way to the door of this computer. Called once, before the first document is applied.
func (m *netmapManager) UseDoor(socket, list string, programs []netip.AddrPort) error {
	way, err := newDoorway(socket, list, m.netfilter, m.whois)
	if err != nil || way == nil {
		return err
	}
	if m.dev == nil {
		return errors.New("a door needs the data plane")
	}
	if err := m.dev.SetDoorway(&dataplane.Doorway{May: way.may, Bring: way.bring}); err != nil {
		return fmt.Errorf("door: %w", err)
	}
	way.programs = programs
	way.offers = func(at netip.AddrPort) bool { return m.lan.offers(at) }
	m.door, m.judgePages = way, m.dev.JudgePages
	return nil
}
