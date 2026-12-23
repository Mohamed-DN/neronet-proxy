package transport

import (
	"crypto/subtle"
	"encoding/binary"

	"golang.org/x/crypto/blake2s"
)

// The only thing the Mux knows about WireGuard's wire format: the sizes and type tags of
// the three handshake messages, which it reads (never alters) to race an initiation over
// several transports and to learn which one answered. The classical values are fixed by the
// protocol (WireGuard whitepaper, section 5.4). The hybrid ones are the same messages with an
// ML-KEM-768 key or ciphertext, and its authentication tag, between the ephemeral key and the
// rest (ADR 0050). wire_test.go checks them against messages the engine really wrote.
const (
	msgInitiation = 1
	msgResponse   = 2
	msgCookie     = 3

	sizeInitiation       = 148
	sizeResponse         = 92
	sizeCookie           = 64
	sizeHybridInitiation = sizeInitiation + 1184 + 16
	sizeHybridResponse   = sizeResponse + 1088 + 16

	// Offsets inside an initiation.
	initSenderOffset = 4

	// Every initiation and response ends with MAC1 and MAC2, 16 bytes each.
	macSize = 16

	// retryFlag is set by the engine in the type field of a hybrid handshake message that is
	// not a first attempt. Classical messages never carry it.
	retryFlag = 1 << 31
)

// isInitiation reports whether a packet is a handshake initiation, classical or hybrid.
// Anything else, including a data packet that happens to have the same length, differs in
// its type tag.
func isInitiation(b []byte) bool {
	return isHandshake(b, msgInitiation, sizeInitiation, sizeHybridInitiation)
}

// isResponse reports whether a packet is a handshake response, classical or hybrid.
func isResponse(b []byte) bool {
	return isHandshake(b, msgResponse, sizeResponse, sizeHybridResponse)
}

func isHandshake(b []byte, tag uint32, classical, hybrid int) bool {
	switch len(b) {
	case classical:
		return binary.LittleEndian.Uint32(b) == tag
	case hybrid:
		return binary.LittleEndian.Uint32(b)&^retryFlag == tag
	}
	return false
}

// sizeKeepalive is a transport message around an empty packet: a 16-byte header and a 16-byte tag.
const sizeKeepalive = 32

// onlyKeepalives reports whether every packet is a keepalive, which no peer answers.
func onlyKeepalives(bufs [][]byte) bool {
	for _, b := range bufs {
		if len(b) != sizeKeepalive || !isTransportData(b) {
			return false
		}
	}
	return true
}

// initiationIndex is the sender index of an initiation, which the answering response
// repeats as its receiver index.
func initiationIndex(b []byte) uint32 {
	return binary.LittleEndian.Uint32(b[initSenderOffset:])
}

// answerIndex returns the index a handshake answer refers to. Both a response (type 2,
// receiver index at byte 8) and a cookie reply (type 3, receiver index at byte 4) prove
// that the peer received the initiation and that the return path works on the transport
// they arrived on.
func answerIndex(b []byte) (uint32, bool) {
	if len(b) < 12 {
		return 0, false
	}
	if isResponse(b) {
		return binary.LittleEndian.Uint32(b[8:]), true
	}
	if len(b) == sizeCookie && binary.LittleEndian.Uint32(b) == msgCookie {
		return binary.LittleEndian.Uint32(b[4:]), true
	}
	return 0, false
}

// mac1Key is the key WireGuard uses to authenticate an initiation to a given responder:
// HASH("mac1----" || responder static public key). An initiation carries no plaintext
// identifier of its target, so this is how the Mux finds which configured peer an
// initiation is for without depending on what the endpoint object remembers.
func mac1Key(responderPub [32]byte) [32]byte {
	h, _ := blake2s.New256(nil)
	h.Write([]byte("mac1----"))
	h.Write(responderPub[:])
	var key [32]byte
	h.Sum(key[:0])
	return key
}

// handshakeIsFor reports whether a handshake initiation or response is addressed to the
// peer whose MAC1 key is given. Both messages carry a MAC1 keyed with the recipient's
// public key, so the sender's choice of recipient is readable without any secret.
func handshakeIsFor(b []byte, key [32]byte) bool {
	if !isInitiation(b) && !isResponse(b) {
		return false
	}
	at := len(b) - 2*macSize
	h, err := blake2s.New128(key[:])
	if err != nil {
		return false
	}
	h.Write(b[:at])
	var sum [macSize]byte
	h.Sum(sum[:0])
	return subtle.ConstantTimeCompare(sum[:], b[at:at+macSize]) == 1
}
