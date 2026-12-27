package transport

import (
	"encoding/binary"
	"encoding/hex"
	"errors"
	"testing"

	"golang.org/x/crypto/blake2s"
	"golang.zx2c4.com/wireguard/conn"
)

const (
	phoneHome   = "198.51.100.7:40001"
	phoneMobile = "203.0.113.5:50000"
)

// receiveFrom is receiveOne that also returns the endpoint WireGuard gets, nil when the packet was dropped.
func receiveFrom(t *testing.T, m *Mux, pkt []byte, addr string) conn.Endpoint {
	t.Helper()
	from, _ := conn.NewStdNetBind().ParseEndpoint(addr)
	fn := m.wrapReceive(UDP, func(packets [][]byte, sizes []int, eps []conn.Endpoint) (int, error) {
		sizes[0], eps[0] = copy(packets[0], pkt), from
		return 1, nil
	})
	sizes, eps := []int{0}, []conn.Endpoint{nil}
	if _, err := fn([][]byte{make([]byte, 2048)}, sizes, eps); err != nil {
		t.Fatal(err)
	}
	if sizes[0] == 0 {
		return nil
	}
	return eps[0]
}

func dataFor(index uint32) []byte {
	b := wirePacket(4, 64)
	binary.LittleEndian.PutUint32(b[4:], index)
	return b
}

// connected gives the device a session at its first address and returns the index the gateway chose for it.
func connected(t *testing.T, m *Mux, response []byte) uint32 {
	t.Helper()
	if err := m.Send([][]byte{response}, unattributed(t, phoneHome)); err != nil {
		t.Fatal(err)
	}
	return binary.LittleEndian.Uint32(response[4:])
}

// initiationWith is an initiation to the device with an index of the test's choice, under a MAC1 of its own.
func initiationWith(index uint32) []byte {
	b := handshakeTo(msgInitiation, devPub)
	binary.LittleEndian.PutUint32(b[4:], index)
	key := mac1Key(devPub)
	h, _ := blake2s.New128(key[:])
	h.Write(b[:len(b)-2*macSize])
	copy(b[len(b)-2*macSize:], h.Sum(nil))
	return b
}

// owner is the peer whose address it is, by the first digits of its key; "" for nobody.
func owner(m *Mux, addr string) string {
	if ps := m.incomingPeer(UDP, addr); ps != nil {
		return ps.key[:2]
	}
	return ""
}

func TestAMovedDeviceIsFollowedOnceWireGuardAnswersIt(t *testing.T) {
	m, udp := gateway(t)
	index := connected(t, m, handshakeTo(msgResponse, devPub))

	ep := receiveFrom(t, m, dataFor(index), phoneMobile)
	if ep == nil {
		t.Fatal("data of the device's own session was dropped at its new address")
	}
	if owner(m, phoneMobile) != "" || owner(m, phoneHome) != "d1" {
		t.Fatal("a packet that nobody has authenticated moved the device")
	}
	sent := udp.count()
	if err := m.Send([][]byte{wirePacket(4, 64)}, ep); err != nil || udp.count() != sent+1 {
		t.Fatalf("the device was not answered where it is: %v", err)
	}
	if owner(m, phoneMobile) != "d1" || owner(m, phoneHome) != "" {
		t.Fatal("the device must have its new address, and only that one")
	}
}

func TestDataThatNamesNoSessionOfADeviceIsDropped(t *testing.T) {
	m, _ := gateway(t)
	index := connected(t, m, handshakeTo(msgResponse, devPub))
	for name, pkt := range map[string][]byte{
		"another index":   dataFor(index + 1),
		"index zero":      dataFor(0),
		"too short":       dataFor(index)[:31],
		"not data at all": append([]byte{5, 0, 0, 0}, dataFor(index)[4:]...),
	} {
		if receiveFrom(t, m, pkt, phoneMobile) != nil {
			t.Errorf("%s reached WireGuard", name)
		}
	}
	// Not a profile device any more: its sessions name nobody.
	ps := m.peerByKey(hex.EncodeToString(devPub[:]))
	ep := receiveFrom(t, m, dataFor(index), phoneMobile)
	m.RemovePeer(ps.key)
	if receiveFrom(t, m, dataFor(index), phoneMobile) != nil {
		t.Error("data of a removed device reached WireGuard")
	}
	if err := m.Send([][]byte{wirePacket(4, 64)}, ep); !errors.Is(err, ErrNoPath) {
		t.Errorf("a removed device was answered: %v", err)
	}
}

func TestAMeshPeerIsNotFollowed(t *testing.T) {
	m, _ := gateway(t)
	response := handshakeTo(msgResponse, meshPub)
	declared := unattributed(t, "10.0.0.2:51820")
	if err := m.Send([][]byte{response}, declared); err != nil {
		t.Fatal(err)
	}
	if receiveFrom(t, m, dataFor(binary.LittleEndian.Uint32(response[4:])), phoneMobile) != nil {
		t.Fatal("a mesh peer was heard at an address it never declared")
	}
}

// A phone without a signal answers none of the gateway's initiations. They must not push out the session it still has,
// and the one it does answer counts.
func TestOnlyAnAnsweredInitiationIsASession(t *testing.T) {
	m, _ := gateway(t)
	index := connected(t, m, handshakeTo(msgResponse, devPub))
	var last uint32
	for i := range uint32(20) {
		last = 1000 + i
		initiation := initiationWith(last)
		if err := m.Send([][]byte{initiation}, unattributed(t, phoneHome)); err != nil {
			t.Fatal(err)
		}
	}
	if receiveFrom(t, m, dataFor(last), phoneMobile) != nil {
		t.Fatal("an initiation nobody answered is a session")
	}
	if receiveFrom(t, m, dataFor(index), phoneMobile) == nil {
		t.Fatal("the device's session was forgotten")
	}
	response := wirePacket(msgResponse, sizeResponse)
	binary.LittleEndian.PutUint32(response[8:], last)
	receiveFrom(t, m, response, phoneHome)
	if receiveFrom(t, m, dataFor(last), phoneMobile) == nil {
		t.Fatal("the session the device answered for is not known")
	}
}

func TestOnlyTheLatestSessionsAreRemembered(t *testing.T) {
	m, _ := gateway(t)
	ps := m.peerByKey(hex.EncodeToString(devPub[:]))
	ps.mu.Lock()
	for index := uint32(1); index <= 5; index++ {
		ps.gaveIndexLocked(index)
	}
	ps.mu.Unlock()
	for index := uint32(1); index <= 5; index++ {
		if heard := receiveFrom(t, m, dataFor(index), phoneMobile) != nil; heard != (index > 5-ownIndexes) {
			t.Errorf("session %d heard: %v", index, heard)
		}
	}
}
