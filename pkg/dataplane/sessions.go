package dataplane

import (
	"encoding/hex"
	"sync"

	"github.com/tailscale/wireguard-go/device"
)

// sessionKinds records what kind of handshake each live session came from, as the engine
// reports it. The zero value is ready to use.
type sessionKinds struct {
	mu   sync.Mutex
	kind map[string]bool // public key, hex -> hybrid
	logf func(format string, args ...any)
}

// note is the engine's callback. It must not call back into the device.
func (s *sessionKinds) note(peer device.NoisePublicKey, info device.PeerSessionInfo) {
	key := hex.EncodeToString(peer[:])
	s.mu.Lock()
	defer s.mu.Unlock()
	if info.State != device.PeerSessionEstablished {
		delete(s.kind, key)
		return
	}
	if s.kind == nil {
		s.kind = make(map[string]bool)
	}
	was, known := s.kind[key]
	s.kind[key] = info.Hybrid
	if s.logf != nil && (!known || was != info.Hybrid) {
		if info.Hybrid {
			s.logf("[dataplane] session with peer %.8s: hybrid key exchange (X25519 + ML-KEM-768)", key)
		} else {
			s.logf("[dataplane] session with peer %.8s: classical key exchange (X25519)", key)
		}
	}
}

func (s *sessionKinds) hybrid(key string) bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.kind[key]
}

func (s *sessionKinds) forget(key string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.kind, key)
}
