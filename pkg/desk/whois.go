package desk

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"sync"
	"time"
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
	heard   time.Time
	stale   bool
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
	w.callers, w.heard = nil, time.Time{}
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
	w.callers, w.heard, w.stale = callers, time.Now(), line.Stale
}
