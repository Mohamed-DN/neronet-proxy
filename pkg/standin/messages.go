package standin

import (
	"errors"
	"fmt"
	"net/netip"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
)

// GrantTime is how far ahead of its making a grant may end.
const GrantTime = time.Hour

// Kind says how much a grant allows.
type Kind string

const (
	// KindHome says that the number belongs to home again. It has no end.
	KindHome Kind = "home"
	// KindNetwork lets a stand-in keep the network going, and take nothing away.
	KindNetwork Kind = "network"
	// KindPeople lets it take away too.
	KindPeople Kind = "people"
)

// Grant is the judge's word on who commands. Times are Unix seconds.
type Grant struct {
	Number    uint64 `json:"number"`
	Kind      Kind   `json:"kind"`
	ServerKey string `json:"server_key"`
	IssuedAt  int64  `json:"issued_at"`
	NotAfter  int64  `json:"not_after"`
}

func (g *Grant) Check() error {
	if g.Number == 0 || g.IssuedAt <= 0 {
		return errors.New("a grant without a number or a time")
	}
	if !isKey(g.ServerKey) {
		return errors.New("a grant that names no server key")
	}
	switch g.Kind {
	case KindHome:
		if g.NotAfter != 0 {
			return errors.New("a grant for home with an end")
		}
	case KindNetwork, KindPeople:
		if g.NotAfter <= g.IssuedAt || g.NotAfter-g.IssuedAt > int64(GrantTime/time.Second) {
			return fmt.Errorf("a grant from %d to %d", g.IssuedAt, g.NotAfter)
		}
	default:
		return fmt.Errorf("a grant of the unknown kind %q", g.Kind)
	}
	return nil
}

func (k Kind) rank() int {
	switch k {
	case KindHome:
		return 3
	case KindPeople:
		return 2
	case KindNetwork:
		return 1
	}
	return 0
}

// Newer says whether g counts rather than old: the higher number, then the kind, then the later end.
func (g Grant) Newer(old Grant) bool {
	if g.Number != old.Number {
		return g.Number > old.Number
	}
	if g.Kind != old.Kind {
		return g.Kind.rank() > old.Kind.rank()
	}
	return g.NotAfter > old.NotAfter
}

// StatePeer is one peer of a node: its key and the prefixes of the mesh that lead to it, those of the devices behind it
// included.
type StatePeer struct {
	PublicKey string   `json:"public_key"`
	Overlay   []string `json:"overlay"`
	// EndsAt is when home would take the peer away (RFC 3339). Absent, it has no end.
	EndsAt string `json:"ends_at,omitempty"`
	// ACL is the policy of a device that this node, a gateway, applies for it. Absent, the state says nothing about it.
	ACL *acl.CompiledPeerPolicy `json:"acl,omitempty"`
}

// NodeState is what home last said about one node: who its peers are, and what may pass. Number is the version of the map
// it was made from.
type NodeState struct {
	NodeID     string                  `json:"node_id"`
	Number     uint64                  `json:"number"`
	MadeAt     int64                   `json:"made_at"`
	BackupDays int                     `json:"backup_days"`
	Peers      []StatePeer             `json:"peers"`
	ACL        *acl.CompiledPeerPolicy `json:"acl"`
}

func (s *NodeState) Check() error {
	if s.NodeID == "" || s.Number == 0 || s.MadeAt <= 0 {
		return errors.New("a state without a node, a number or a time")
	}
	seen := make(map[string]bool, len(s.Peers))
	for _, p := range s.Peers {
		if !isKey(p.PublicKey) || seen[p.PublicKey] {
			return fmt.Errorf("a state with the peer key %.16q twice, or no key", p.PublicKey)
		}
		seen[p.PublicKey] = true
		for _, raw := range p.Overlay {
			if _, err := netip.ParsePrefix(raw); err != nil {
				return err
			}
		}
		if p.EndsAt != "" {
			if _, err := time.Parse(time.RFC3339, p.EndsAt); err != nil {
				return err
			}
		}
	}
	return nil
}

// BeatRequest is what a node sends to a stand-in. Endpoints are "address:port", RelayHomes the ids of relays.
type BeatRequest struct {
	NodeID     string   `json:"node_id"`
	Nonce      string   `json:"nonce"`
	Endpoints  []string `json:"endpoints"`
	RelayHomes []string `json:"relay_homes"`
}

func (r *BeatRequest) Check() error {
	if r.NodeID == "" {
		return errors.New("a beat of no node")
	}
	if _, err := lowerHex(r.Nonce, 16); err != nil {
		return fmt.Errorf("the nonce: %w", err)
	}
	return nil
}

// Live is where a node was last heard.
type Live struct {
	PublicKey  string   `json:"public_key"`
	Endpoints  []string `json:"endpoints"`
	RelayHomes []string `json:"relay_homes"`
}

// Beat is the answer to a BeatRequest.
type Beat struct {
	Nonce  string    `json:"nonce"`
	NodeID string    `json:"node_id"`
	At     int64     `json:"at"`
	Grant  *Envelope `json:"grant"`
	State  *Envelope `json:"state"`
	Live   []Live    `json:"live"`
	List   *Envelope `json:"list"`
}

func (b *Beat) Check() error {
	if b.NodeID == "" || b.Nonce == "" || b.Grant == nil || b.State == nil {
		return errors.New("a beat without its node, nonce, grant or state")
	}
	return nil
}

// Kinds of an Entry.
const (
	EntryDevice = "device"
	EntryPerson = "person"
)

// Entry is one thing a stand-in took away. N is never used again under the same number.
type Entry struct {
	N    uint64 `json:"n"`
	Kind string `json:"kind"`
	// ID is the public key of the device, or the id of the person. A node is not told the key of a device that it does not
	// know: the entry is then there with its number alone.
	ID string `json:"id"`
	// Devices are the public keys that it closed.
	Devices []string `json:"devices"`
	At      int64    `json:"at"`
}

// List is everything a stand-in took away under one number.
type List struct {
	Number   uint64  `json:"number"`
	Last     uint64  `json:"last"`
	Entries  []Entry `json:"entries"`
	Complete bool    `json:"complete"`
}

// Check refuses a list that is cut short, and one with a kind it does not know: what is not understood was not taken away.
func (l *List) Check() error {
	if l.Number == 0 || !l.Complete || l.Last != uint64(len(l.Entries)) {
		return fmt.Errorf("a list that is not whole: %d entries of %d", len(l.Entries), l.Last)
	}
	for i, e := range l.Entries {
		if e.N != uint64(i)+1 {
			return fmt.Errorf("entry %d of a list has the number %d", i+1, e.N)
		}
		switch {
		case e.Kind == EntryDevice && (isKey(e.ID) || e.ID == "" && len(e.Devices) == 0), e.Kind == EntryPerson && e.ID != "":
		default:
			return fmt.Errorf("entry %d of a list is of the unknown kind %q, or names nothing", e.N, e.Kind)
		}
		for _, key := range e.Devices {
			if !isKey(key) {
				return fmt.Errorf("entry %d of a list names a device without a key", e.N)
			}
		}
	}
	return nil
}

// For is the list for somebody who knows only these keys: every entry, without the other keys.
func (l *List) For(knows func(key string) bool) *List {
	out := *l
	out.Entries = make([]Entry, len(l.Entries))
	for i, e := range l.Entries {
		if e.Kind == EntryDevice && !knows(e.ID) {
			e.ID = ""
		}
		devices := []string{}
		for _, key := range e.Devices {
			if knows(key) && (e.Kind != EntryDevice || e.ID != "") {
				devices = append(devices, key)
			}
		}
		e.Devices = devices
		out.Entries[i] = e
	}
	return &out
}
