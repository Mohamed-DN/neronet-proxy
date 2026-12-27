package meshnode

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"maps"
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

// DoorLinksCapability tells it that the door opens pages to who comes through an entrance with a link (ADR 0092).
const DoorLinksCapability = "door-links-v1"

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
	written map[string][]byte // by file
	name    string            // the certificate is for
	pages   []string          // ids of the document
	left    map[string]string // those of them that the door never hears of, and the state they have
	links   []control.DoorLink
	// linked are the pages with a link that has not ended, opens the ids of those links.
	linked, opens map[string]bool
}

// maxDoorPages is as many as a node reports on.
const maxDoorPages = 256

// maxDoorLinks is as many as the contract allows.
const maxDoorLinks = 256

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
// the gateway in front of it is gone, opens none. An entrance opens those alone that have a link.
func (w *doorway) may(from netip.Addr, page dataplane.ServiceAddress, entrance bool) bool {
	return w.whois.device(from) != "" && w.policy.PortCanBeOpenedBy(from.AsSlice(), acl.ProtocolTCP, page.Node.Port()) &&
		(!entrance || w.hasLink(page.Page))
}

func (w *doorway) hasLink(page string) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.linked[page]
}

func (w *doorway) bring(ctx context.Context, v dataplane.PageVisit) (net.Conn, error) {
	device := w.whois.device(v.From)
	if device == "" {
		return nil, errors.New("nobody has this address")
	}
	if v.Entrance {
		device = "" // the entrance is not who comes. A door from before links refuses this.
	}
	line, err := json.Marshal(door.Visit{Service: v.Page, Device: device, From: v.From, Plain: v.Plain, Entrance: v.Entrance})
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
	return w.put(w.list, raw)
}

// put writes a file for the door in one step, so that it never reads half of it. The group reads it, as it shares the
// directory. What did not change is not written again.
func (w *doorway) put(path string, raw []byte) error {
	if was, ok := w.written[path]; ok && bytes.Equal(raw, was) {
		return nil
	}
	made, err := os.CreateTemp(filepath.Dir(path), ".pages")
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(made.Name()) }()
	_, err = made.Write(append(raw, '\n'))
	if err = errors.Join(err, made.Chmod(0o640), made.Close()); err != nil {
		return err
	}
	if err := os.Rename(made.Name(), path); err != nil {
		return err
	}
	if w.written == nil {
		w.written = map[string][]byte{}
	}
	w.written[path] = raw
	return nil
}

// offer passes on the certificate the control plane got for the door, or that it gets none. It is public, and the door uses
// it only with a key of its own.
func (w *doorway) offer(c *control.DoorCertificate) error {
	var o door.Offer
	if c != nil {
		o = door.Offer{Name: c.Name, Chain: c.Chain}
	}
	w.mu.Lock()
	w.name = o.Name
	w.mu.Unlock()
	raw, err := json.Marshal(o)
	if err != nil {
		return err
	}
	return w.put(filepath.Join(filepath.Dir(w.list), door.OffersFile), raw)
}

// request asks the door what it wants its next certificate with.
func (w *doorway) request() *control.DoorRequest {
	w.mu.Lock()
	name := w.name
	w.mu.Unlock()
	if name == "" {
		return nil
	}
	var said *door.Request
	// No more than a request can have, for the control plane refuses a heartbeat with anything else in it.
	if err := w.ask(door.Visit{Request: true}, &said); err != nil || said == nil || said.Name != name ||
		len(said.PublicKey) == 0 || len(said.PublicKey) > 128 || len(said.Signature) == 0 || len(said.Signature) > 128 ||
		said.InUse != "" && !door.IsKey(said.InUse) {
		return nil
	}
	return &control.DoorRequest{PublicKey: base64.StdEncoding.EncodeToString(said.PublicKey),
		Signature: base64.StdEncoding.EncodeToString(said.Signature), InUse: said.InUse}
}

// writeLinks gives the door the links that have not ended by this time, which is better than the door's own clock where that
// starts in the past. It says whether a page has got its first one or lost its last.
func (w *doorway) writeLinks(now time.Time) (changed bool, err error) {
	w.mu.Lock()
	links := w.links
	w.mu.Unlock()
	list, linked, opens := []door.Link{}, map[string]bool{}, map[string]bool{}
	for _, l := range links {
		end, err := time.Parse(time.RFC3339, l.EndsAt)
		if err != nil || !now.Before(end) {
			continue
		}
		list = append(list, door.Link{ID: l.ID, Service: l.ServiceID, Name: l.Name, SecretSHA256: l.SecretSHA256, EndsAt: end.UTC()})
		linked[l.ServiceID], opens[l.ID] = true, true
	}
	raw, err := json.MarshalIndent(list, "", " ")
	if err != nil {
		return false, err
	}
	w.mu.Lock()
	changed = !maps.Equal(linked, w.linked)
	w.linked, w.opens = linked, opens
	w.mu.Unlock()
	return changed, w.put(filepath.Join(filepath.Dir(w.list), door.LinksFile), raw)
}

// linkUses asks the door when the links were last used. Only those of the list count, whatever it says.
func (w *doorway) linkUses() []control.LinkUse {
	w.mu.Lock()
	opens := w.opens
	w.mu.Unlock()
	if len(opens) == 0 {
		return nil
	}
	var said []door.LinkUse
	if err := w.ask(door.Visit{Uses: true}, &said); err != nil {
		return nil // also a door from before links
	}
	last := map[string]time.Time{}
	for _, u := range said {
		if y := u.At.UTC().Year(); opens[u.ID] && u.At.After(last[u.ID]) && y >= 2000 && y < 9999 {
			last[u.ID] = u.At
		}
	}
	out := make([]control.LinkUse, 0, len(last))
	for _, id := range slices.Sorted(maps.Keys(last)) {
		out = append(out, control.LinkUse{ID: id, At: last[id].UTC().Truncate(time.Minute).Format(time.RFC3339)})
	}
	return out
}

// states asks the door how its pages are doing. Only those of the list count, whatever it says.
func (w *doorway) states() []control.DoorPageState {
	w.mu.Lock()
	ids, left := w.pages, w.left
	w.mu.Unlock()
	if len(ids) == 0 {
		return nil
	}
	var said []door.State
	err := w.ask(door.Visit{States: true}, &said)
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

// ask puts a question to the door itself.
func (w *doorway) ask(what door.Visit, answer any) error {
	line, err := json.Marshal(what)
	if err != nil {
		return err
	}
	c, err := net.DialTimeout("unix", w.socket, time.Second)
	if err != nil {
		return err
	}
	defer func() { _ = c.Close() }()
	_ = c.SetDeadline(time.Now().Add(time.Second))
	if _, err := c.Write(append(line, '\n')); err != nil {
		return err
	}
	return json.NewDecoder(io.LimitReader(c, 1<<20)).Decode(answer)
}

// installPages tells the door what it serves. Callers hold applyMu.
func (m *netmapManager) installPages(doc *control.NetmapResponse) {
	m.noteLinks(doc)
	if m.door == nil {
		return
	}
	var pages []control.DoorPage
	var certificate *control.DoorCertificate
	if doc != nil {
		pages, certificate = doc.Self.DoorPages, doc.Self.DoorCertificate
	}
	if err := m.door.offer(certificate); err != nil {
		log.Printf("[SOVEREIGN-NODE] Door: its certificate could not be passed on: %v", err)
	}
	if err := m.door.write(pages); err != nil {
		log.Printf("[SOVEREIGN-NODE] Door: its list of pages could not be written: %v", err)
	}
}

// noteLinks takes the links and the entrances of a document. The old entrances stay ones beside the new until the policy of
// the document is in force (settleEntrances): the one before may still let them in. Callers hold applyMu.
func (m *netmapManager) noteLinks(doc *control.NetmapResponse) {
	var links []control.DoorLink
	if doc != nil {
		links = doc.Self.DoorLinks
		m.setEntrances(append(entrancesOf(doc), m.entrances...))
	}
	if m.door != nil {
		m.door.mu.Lock()
		m.door.links = links[:min(len(links), maxDoorLinks)]
		m.door.mu.Unlock()
	}
	if doc == nil {
		m.judgeLinks(time.Now())
	}
}

// settleEntrances leaves only the entrances of the document in force. Callers hold applyMu.
func (m *netmapManager) settleEntrances(doc *control.NetmapResponse) {
	m.entrances = entrancesOf(doc)
	m.setEntrances(m.entrances)
}

func (m *netmapManager) setEntrances(from []netip.Addr) {
	if m.dev != nil {
		m.dev.SetEntrances(from)
	}
}

func entrancesOf(doc *control.NetmapResponse) []netip.Addr {
	var out []netip.Addr
	for _, raw := range doc.Self.DoorEntrances {
		if a, err := netip.ParseAddr(raw); err == nil {
			out = append(out, a.Unmap())
		}
	}
	return out
}

// judgeLinks tells the door which links hold at this time. Callers hold applyMu.
func (m *netmapManager) judgeLinks(now time.Time) {
	if m.door == nil {
		return
	}
	changed, err := m.door.writeLinks(now)
	if err != nil {
		log.Printf("[SOVEREIGN-NODE] Door: its list of links could not be written: %v", err)
	}
	if changed && m.judgePages != nil {
		m.judgePages()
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
