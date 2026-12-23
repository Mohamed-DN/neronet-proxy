package desk

import (
	"bufio"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strings"
	"sync"
	"time"
	"unicode"
)

// Caller is who stands behind an overlay address, as the node beside this program says (docs/WHOIS.md).
type Caller struct {
	Person string // the account's id
	Device string // the device's id
	Key    string // the device's public key
}

const (
	whoisSilence = 6 * time.Second // three missed "alive" lines: nothing is known any more
	visitSilence = 4 * time.Second // less for an open visit, so that it is over within 5 s
	whoisLimit   = 16 << 20
)

// whois keeps the node's table of devices. Its zero value knows nobody.
type whois struct {
	mu      sync.Mutex
	callers map[netip.Addr]Caller
	name    string            // of this computer in the mesh, as the console links to it
	named   map[string]string // by account id: whom the console lets ask for this screen, and their names
	devices map[string]string // by device id: the names of their devices
	heard   time.Time
	stale   bool
}

type guest struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type whoisLine struct {
	V       int    `json:"v"`
	Type    string `json:"type"`
	Boot    string `json:"boot"`
	Seq     uint64 `json:"seq"`
	Stale   bool   `json:"stale"`
	Error   string `json:"error"`
	Devices []struct {
		Addresses []netip.Addr `json:"addresses"`
		NodeID    string       `json:"node_id"`
		PublicKey string       `json:"public_key"`
		Kind      string       `json:"kind"`
		PersonID  string       `json:"person_id"`
		Forwards  bool         `json:"forwards"`
	} `json:"devices"`
	Screen struct {
		Name    string  `json:"name"`
		People  []guest `json:"people"`
		Devices []guest `json:"devices"`
	} `json:"screen"`
}

// lookup answers for a new caller: only from a table the node still calls current.
func (w *whois) lookup(addr netip.Addr) (Caller, bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.stale || time.Since(w.heard) > whoisSilence {
		return Caller{}, false
	}
	c, ok := w.callers[addr.Unmap()]
	return c, ok
}

// still says why an open visit may not go on, or nothing. A stale table and a node that does not answer end it: nobody
// would hear that the access was taken back.
func (w *whois) still(addr netip.Addr, c Caller) string {
	w.mu.Lock()
	defer w.mu.Unlock()
	switch {
	case w.stale || time.Since(w.heard) > visitSilence:
		return endedUnsure
	case w.callers[addr.Unmap()] != c:
		return endedAccess
	}
	return ""
}

func (w *whois) forget() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.callers, w.named, w.devices, w.heard = nil, nil, nil, time.Time{}
}

// watch follows the node's socket until ctx ends, and connects again when it is lost.
func (w *whois) watch(ctx context.Context, socket string, logf func(string, ...any)) {
	said := ""
	for ctx.Err() == nil {
		err := w.follow(ctx, socket, func() { said = "" })
		w.forget()
		if ctx.Err() == nil && err.Error() != said {
			said = err.Error()
			logf("the node does not say who is calling, so nobody is let in: %v", err)
		}
		select {
		case <-ctx.Done():
		case <-time.After(time.Second):
		}
	}
}

func (w *whois) follow(ctx context.Context, socket string, connected func()) error {
	conn, err := (&net.Dialer{Timeout: whoisSilence}).DialContext(ctx, "unix", socket)
	if err != nil {
		return err
	}
	defer conn.Close()
	defer context.AfterFunc(ctx, func() { conn.Close() })()
	if _, err := conn.Write([]byte("{\"v\":1,\"cmd\":\"watch\"}\n")); err != nil {
		return err
	}
	in := bufio.NewScanner(conn)
	in.Buffer(make([]byte, 0, 64<<10), whoisLimit)
	var boot string
	var seq uint64
	for {
		_ = conn.SetReadDeadline(time.Now().Add(whoisSilence))
		if !in.Scan() {
			return errors.Join(errors.New("the connection ended"), in.Err())
		}
		var line whoisLine
		if err := json.Unmarshal(in.Bytes(), &line); err != nil {
			return err
		}
		switch {
		case line.V != 1:
			return fmt.Errorf("version %d of the protocol is not known", line.V)
		case line.Type == "table":
			boot, seq = line.Boot, line.Seq
			w.learn(line)
			connected()
		case line.Type == "alive" && line.Boot == boot && line.Seq == seq:
			w.mu.Lock()
			w.heard, w.stale = time.Now(), line.Stale
			w.mu.Unlock()
		case line.Type == "alive":
			return errors.New("a table was missed")
		case line.Type == "error":
			return errors.New(line.Error)
		}
	}
}

// calls says whether the console links to this computer under a name.
func (w *whois) calls(name string) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.name != "" && w.name == strings.ToLower(name)
}

// guests are the people the console names, by account id, and whether the node answers and calls that current.
func (w *whois) guests() (map[string]string, bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.named, !w.stale && time.Since(w.heard) <= whoisSilence
}

// plain makes a name that came from the console fit for the question: one short line, without the characters that turn
// text around or hide it.
func plain(name string) string {
	name = strings.Join(strings.FieldsFunc(name, func(r rune) bool { return !unicode.IsGraphic(r) || unicode.IsSpace(r) }), " ")
	if r := []rune(name); len(r) > 64 {
		name = string(r[:64]) + "…"
	}
	return name
}

func names(of []guest) map[string]string {
	named := make(map[string]string)
	for _, g := range of {
		if g.ID != "" {
			named[g.ID] = cmp.Or(plain(g.Name), plain(g.ID))
		}
	}
	return named
}

// device is what the question calls a device.
func (w *whois) device(id string) string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return cmp.Or(w.devices[id], id)
}

func (w *whois) learn(line whoisLine) {
	callers := make(map[netip.Addr]Caller)
	for _, d := range line.Devices {
		// A device that carries other machines' traffic does not say which of them is calling.
		if d.Kind != "person" || d.PersonID == "" || d.PublicKey == "" || d.Forwards {
			continue
		}
		for _, a := range d.Addresses {
			callers[a.Unmap()] = Caller{Person: d.PersonID, Device: d.NodeID, Key: d.PublicKey}
		}
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	w.name = strings.ToLower(line.Screen.Name)
	w.callers, w.named, w.devices, w.heard, w.stale = callers, names(line.Screen.People), names(line.Screen.Devices), time.Now(), line.Stale
}
