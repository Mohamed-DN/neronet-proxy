package main

import (
	"encoding/hex"
	"encoding/json"
	"errors"

	"github.com/sovereign/proxy/v4/pkg/standin"
)

// device is one row of the opened network box.
type device struct {
	id, key    string
	credential [32]byte // SHA-256 of what it shows here
	state      *standin.Envelope
	peers      map[string]bool // keys of those it may hear of
	knows      map[string]bool // keys it has in home's word: its own, its peers and those behind them
}

// network is the opened network box, by node id.
type network map[string]*device

// people is the opened people box.
type people struct {
	codes   map[string]string // SHA-256 of a code: the person
	names   map[string]string
	order   []string // persons as home listed them
	devices []standin.BoxDevice
	unnamed map[string][]string // by person: keys of devices that are closed with them and never shown
}

// keysOf are the keys of all devices of a person.
func (p *people) keysOf(person string) []string {
	keys := []string{}
	for _, d := range p.devices {
		if personOf(d) == person {
			keys = append(keys, d.PublicKey)
		}
	}
	return append(keys, p.unnamed[person]...)
}

func personOf(d standin.BoxDevice) string {
	if d.Person == nil {
		return ""
	}
	return *d.Person
}

func isHex(s string, bytes int) bool {
	if len(s) != 2*bytes {
		return false
	}
	for _, c := range []byte(s) {
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

// readNetwork looks through an opened network box. only, when set, is who may be in it.
func readNetwork(in *standin.NetworkBox, home string, only map[string]bool) (network, error) {
	n := make(network, len(in.Nodes))
	peers := make(map[string][]standin.StatePeer, len(in.Nodes))
	keys := map[string]string{} // the one copy of each key that is kept
	for _, row := range in.Nodes {
		if row.NodeID == "" || !isHex(row.PublicKey, 32) || !isHex(row.CredentialSHA256, 32) || keys[row.PublicKey] != "" {
			return nil, errors.New("the network box holds a device that is not in order")
		}
		keys[row.PublicKey] = row.PublicKey
		if only != nil && !only[row.PublicKey] {
			continue
		}
		var state standin.NodeState
		if err := standin.Open(home, standin.TypeNodeState, row.State, &state); err != nil || state.NodeID != row.NodeID || n[row.NodeID] != nil {
			return nil, errors.New("the network box holds a state that home has not signed for that device")
		}
		d := &device{id: row.NodeID, key: row.PublicKey, state: row.State}
		raw, _ := hex.DecodeString(row.CredentialSHA256)
		copy(d.credential[:], raw)
		peers[row.NodeID] = state.Peers
		d.knows = map[string]bool{row.PublicKey: true}
		for _, p := range state.Peers {
			d.knows[p.PublicKey] = true
		}
		for _, key := range row.Others {
			if !isHex(key, 32) {
				return nil, errors.New("the network box holds a key that is not in order")
			}
			d.knows[key] = true
		}
		n[row.NodeID] = d
	}
	if len(n) == 0 {
		return nil, errors.New("the network box holds no device")
	}
	for id, d := range n {
		d.peers = make(map[string]bool, len(peers[id]))
		for _, p := range peers[id] {
			if key := keys[p.PublicKey]; key != "" && key != d.key {
				d.peers[key] = true
			}
		}
	}
	return n, nil
}

func readPeople(in *standin.PeopleBox) (*people, error) {
	p := &people{codes: map[string]string{}, names: map[string]string{}, devices: in.Devices, unnamed: map[string][]string{}}
	seen := map[string]bool{}
	for _, one := range in.People {
		if one.ID == "" || p.names[one.ID] != "" {
			return nil, errors.New("the people box holds a person who is not in order")
		}
		p.names[one.ID] = one.Name
		if one.Name == "" {
			p.names[one.ID] = one.ID
		}
		p.order = append(p.order, one.ID)
		for _, key := range one.Keys {
			if !isHex(key, 32) || seen[key] {
				return nil, errors.New("the people box holds a key that is not in order")
			}
			seen[key] = true
		}
		p.unnamed[one.ID] = one.Keys
	}
	for _, c := range in.Codes {
		for _, hash := range c.SHA256 {
			if !isHex(hash, 32) || p.names[c.Person] == "" || p.codes[hash] != "" {
				return nil, errors.New("the people box holds a code that is not in order")
			}
			p.codes[hash] = c.Person
		}
	}
	for _, d := range in.Devices {
		if !isHex(d.PublicKey, 32) || seen[d.PublicKey] || personOf(d) != "" && p.names[personOf(d)] == "" {
			return nil, errors.New("the people box holds a device that is not in order")
		}
		seen[d.PublicKey] = true
	}
	return p, nil
}

// box is a box as home sends it.
type box struct {
	standin.Box
	// Erase asks that no older box stays: something was erased at home for good.
	Erase bool `json:"erase"`
}

func readBox(raw []byte, home string) (*box, error) {
	var e standin.Envelope
	if err := json.Unmarshal(raw, &e); err != nil {
		return nil, errors.New("no envelope")
	}
	b := &box{}
	if err := standin.Open(home, standin.TypeBox, &e, b); err != nil {
		return nil, err
	}
	return b, nil
}

func setOf(list []string) map[string]bool {
	set := make(map[string]bool, len(list))
	for _, s := range list {
		set[s] = true
	}
	return set
}
