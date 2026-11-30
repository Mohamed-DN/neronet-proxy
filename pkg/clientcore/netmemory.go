package clientcore

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"
)

// What worked on a network, so that the next start there goes straight to it (ADR 0040, part C).
//
// A network is named by a hash: the default gateway's hardware address (its address when that is not known)
// and the Wi-Fi name when there is one, hashed with a random salt that is made on the installation and kept in
// the same file. The file lives in the app's state directory, readable by the service only. Nothing here is
// sent anywhere: no function in this file reaches the network, and the console never hears of it. Without the
// salt the hash of a gateway address could be reversed by trying every address; with it, the file says nothing
// about where the person has been, even to someone who reads it.

const memoryFile = "transport-memory.json"

// memoryMax bounds the file: the least recently used network is forgotten first.
const memoryMax = 32

type memoryEntry struct {
	Method Method `json:"method"`
	At     int64  `json:"at"`
}

type memoryDoc struct {
	Version  int                    `json:"version"`
	Salt     string                 `json:"salt"`
	Networks map[string]memoryEntry `json:"networks"`
}

type netMemory struct {
	path string
	// network says which network the machine is on now: a stable description, "" when it cannot tell.
	network func() string
	now     func() time.Time
	mu      sync.Mutex
}

func newNetMemory(stateDir string, network func() string) *netMemory {
	return &netMemory{path: filepath.Join(stateDir, memoryFile), network: network, now: time.Now}
}

func (m *netMemory) load() memoryDoc {
	doc := memoryDoc{Version: 1, Networks: map[string]memoryEntry{}}
	if raw, err := os.ReadFile(m.path); err == nil {
		var d memoryDoc
		if json.Unmarshal(raw, &d) == nil && d.Version == 1 && len(d.Salt) == 32 {
			doc = d
			if doc.Networks == nil {
				doc.Networks = map[string]memoryEntry{}
			}
		}
	}
	if len(doc.Salt) != 32 {
		salt := make([]byte, 16)
		if _, err := rand.Read(salt); err != nil {
			return memoryDoc{}
		}
		doc.Salt = hex.EncodeToString(salt)
	}
	return doc
}

func (m *netMemory) key(doc memoryDoc) string {
	if m.network == nil {
		return ""
	}
	id := m.network()
	if id == "" || doc.Salt == "" {
		return ""
	}
	sum := sha256.Sum256([]byte("neronet-network-v1\x00" + doc.Salt + "\x00" + id))
	return hex.EncodeToString(sum[:16])
}

// Recall is the method that last worked on this network, if the app has been here and knows which.
func (m *netMemory) Recall() (Method, bool) {
	if m == nil {
		return "", false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	doc := m.load()
	k := m.key(doc)
	if k == "" {
		return "", false
	}
	e, ok := doc.Networks[k]
	if !ok || !knownMethods[e.Method] {
		return "", false
	}
	return e.Method, true
}

// Remember records that a method was proven on this network (a handshake completed over it).
func (m *netMemory) Remember(method Method) error {
	if m == nil {
		return nil
	}
	if method != MethodWireGuard && method != MethodWireGuardWSS {
		return errors.New("clientcore: only a method that carries traffic is remembered")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	doc := m.load()
	k := m.key(doc)
	if k == "" || doc.Salt == "" {
		return nil
	}
	now := m.now().Unix()
	if e, ok := doc.Networks[k]; ok && e.Method == method && now-e.At < 3600 {
		return nil // already known; the file is not rewritten at every proof
	}
	doc.Networks[k] = memoryEntry{Method: method, At: now}
	if len(doc.Networks) > memoryMax {
		type kv struct {
			k  string
			at int64
		}
		all := make([]kv, 0, len(doc.Networks))
		for key, e := range doc.Networks {
			all = append(all, kv{key, e.At})
		}
		sort.Slice(all, func(i, j int) bool { return all[i].at < all[j].at })
		for _, old := range all[:len(all)-memoryMax] {
			delete(doc.Networks, old.k)
		}
	}
	raw, err := json.Marshal(doc)
	if err != nil {
		return err
	}
	tmp := m.path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, m.path)
}
