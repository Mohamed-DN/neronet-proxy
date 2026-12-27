package transport

import (
	"encoding/binary"
	"slices"

	"golang.zx2c4.com/wireguard/conn"
)

// A profile device that changes network (ADR 0029).
//
// A phone with a plain WireGuard app keeps its session when it goes from Wi-Fi to 5G: its next packet is data from an
// address nobody knows. Dropping it is not an answer the phone can use. It takes the tunnel to be up and makes a new
// handshake only after 15 seconds of silence (KeepaliveTimeout + RekeyTimeout).
//
// So one more packet reaches WireGuard: data from an unknown address whose receiver index this gateway itself gave out
// in a handshake with a profile device. That it reaches WireGuard proves nothing, for the index can be seen on the wire.
// The proof is that WireGuard sends to the address: it moves a peer's endpoint only to the source of a packet that it
// decrypted and that is no replay, and it answers nobody else's data. Then, and not before, the address becomes the
// device's one address, as after a handshake.

// ownIndexes is how many sessions of a device are remembered: WireGuard keeps the previous, the current and the next one.
const ownIndexes = 3

// receiverIndex is the index in a data packet: the one its receiver chose for the session.
func receiverIndex(b []byte) uint32 { return binary.LittleEndian.Uint32(b[4:]) }

// senderIndex is the index the sender of a handshake message chose for the session.
func senderIndex(b []byte) uint32 { return binary.LittleEndian.Uint32(b[4:]) }

// gaveIndexLocked remembers an index this gateway gave to a profile device. Callers hold ps.mu.
func (ps *peerState) gaveIndexLocked(index uint32) {
	if !ps.profile || slices.Contains(ps.gave, index) {
		return
	}
	if len(ps.gave) == ownIndexes {
		ps.gave = append(ps.gave[:0], ps.gave[1:]...)
	}
	ps.gave = append(ps.gave, index)
}

// noteAnsweredLocked remembers the index of this gateway's own initiation once the device answers it. The many
// initiations nobody answers, to a phone without a signal, must not push out the session it still has. Callers hold ps.mu.
func (ps *peerState) noteAnsweredLocked(pkt []byte) {
	if ps.profile && ps.attempt != nil && isResponse(pkt) && binary.LittleEndian.Uint32(pkt[8:]) == ps.attempt.index {
		ps.gaveIndexLocked(ps.attempt.index)
	}
}

// movedProfile is the profile device whose session a data packet from an unknown address names, or nil.
func (m *Mux) movedProfile(pkt []byte) *peerState {
	if !isTransportData(pkt) {
		return nil
	}
	index := receiverIndex(pkt)
	m.peers.mu.RLock()
	defer m.peers.mu.RUnlock()
	for _, ps := range m.peers.byKey {
		ps.mu.Lock()
		found := ps.profile && slices.Contains(ps.gave, index)
		ps.mu.Unlock()
		if found {
			return ps
		}
	}
	return nil
}

// follow gives a profile device the address WireGuard now sends to, which movedProfile let in.
func (m *Mux) follow(ep *endpoint) {
	ps := ep.moved.Swap(nil)
	if ps == nil || m.peerByKey(ps.key) != ps {
		return
	}
	m.peers.mu.RLock()
	defer m.peers.mu.RUnlock()
	if m.giveAddressLocked(ps, ep.inner) {
		ep.peer.Store(ps)
	}
}

// giveAddressLocked makes an address the one address of a profile device. One address, one device: a router that hands
// it to another device moves it. Callers hold m.peers.mu.
func (m *Mux) giveAddressLocked(target *peerState, inner conn.Endpoint) bool {
	addr := inner.DstToString()
	for _, ps := range m.peers.byKey {
		if ps == target {
			continue
		}
		ps.mu.Lock()
		if ps.profile && ps.roamAddr == addr {
			ps.roamAddr, ps.roamEP = "", nil
		}
		ps.mu.Unlock()
	}
	target.mu.Lock()
	defer target.mu.Unlock()
	if !target.profile {
		return false
	}
	target.roamAddr, target.roamEP = addr, inner
	return true
}
