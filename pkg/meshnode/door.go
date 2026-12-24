package meshnode

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/netip"
	"os"
	"path/filepath"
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

	written []byte
}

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
func (w *doorway) write(pages []control.DoorPage) error {
	list := make([]door.Service, 0, len(pages))
	for _, p := range pages {
		at, err := netip.ParseAddrPort(p.Address)
		if err != nil {
			log.Printf("[SOVEREIGN-NODE] Door: %s has no usable address: %v", p.Name, err)
			continue
		}
		list = append(list, door.Service{ID: p.ID, Name: p.Name, OtherOrigins: p.OtherOrigins,
			Target: door.Target{Scheme: p.Scheme, Address: at, Keys: p.Keys}})
	}
	raw, err := json.MarshalIndent(list, "", " ")
	if err != nil {
		return err
	}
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
func (m *netmapManager) UseDoor(socket, list string) error {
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
	m.door, m.judgePages = way, m.dev.JudgePages
	return nil
}
