package transport

import (
	"encoding/hex"
	"testing"
)

// The Mux races initiations, learns paths from answers and binds roaming peers by reading the
// handshake messages. A hybrid message it did not recognise would be sent on one path only,
// or its answer dropped, and the peer would connect on some networks and not on others.
func TestTheMuxReadsHybridHandshakesLikeClassicalOnes(t *testing.T) {
	to, other := mac1Key(devPub), mac1Key(meshPub)
	for name, msgs := range map[string][2][]byte{
		"classical":    {handshakeTo(msgInitiation, devPub), handshakeTo(msgResponse, devPub)},
		"hybrid":       {hybridTo(msgInitiation, devPub, false), hybridTo(msgResponse, devPub, false)},
		"hybrid retry": {hybridTo(msgInitiation, devPub, true), hybridTo(msgResponse, devPub, true)},
	} {
		init, resp := msgs[0], msgs[1]
		if !isInitiation(init) || isResponse(init) || !isResponse(resp) || isInitiation(resp) {
			t.Errorf("%s: messages not told apart", name)
		}
		if _, ok := answerIndex(init); ok {
			t.Errorf("%s: an initiation was read as an answer", name)
		}
		if _, ok := answerIndex(resp); !ok {
			t.Errorf("%s: a response was not read as an answer", name)
		}
		for _, m := range msgs {
			if !handshakeIsFor(m, to) {
				t.Errorf("%s: MAC1 of a %d byte message not verified for its recipient", name, len(m))
			}
			if handshakeIsFor(m, other) {
				t.Errorf("%s: a %d byte message verified for a peer it is not for", name, len(m))
			}
			m[len(m)-40] ^= 1
			if handshakeIsFor(m, to) {
				t.Errorf("%s: a changed %d byte message still verified", name, len(m))
			}
		}
	}
}

func TestOnlyWholeHandshakeMessagesAreHandshakes(t *testing.T) {
	flagged := handshakeTo(msgInitiation, devPub)
	flagged[3] |= 0x80 // the retry flag exists on hybrid messages only
	for name, b := range map[string][]byte{
		"empty":                   nil,
		"three bytes":             {1, 0, 0},
		"cut hybrid initiation":   hybridTo(msgInitiation, devPub, false)[:1347],
		"cut hybrid response":     hybridTo(msgResponse, devPub, false)[:1195],
		"data of 1348 bytes":      wirePacket(msgData, 1348),
		"data of 1196 bytes":      wirePacket(msgData, 1196),
		"classical with the flag": flagged,
		"response, wrong size":    wirePacket(msgResponse, 1348),
		"initiation, wrong size":  wirePacket(msgInitiation, 1196),
	} {
		if isInitiation(b) || isResponse(b) || handshakeIsFor(b, mac1Key(devPub)) {
			t.Errorf("%s was taken for a handshake", name)
		}
	}
}

// ADR 0044: a peer that declares no address is answered where its authenticated handshake came
// from. The answer to a hybrid initiation is a hybrid response.
func TestAHybridAnswerTeachesTheAddressOfAPeerThatDeclaresNone(t *testing.T) {
	for _, retry := range []bool{false, true} {
		r := newLearnRig(t)
		if !receiveOne(t, r.m, hybridTo(msgInitiation, [32]byte{0x01}, retry), phoneAddr) {
			t.Fatalf("retry=%v: a hybrid initiation from a new address was dropped", retry)
		}
		if err := r.m.Send([][]byte{hybridTo(msgResponse, phonePub, retry)}, unattributed(t, phoneAddr)); err != nil {
			t.Fatalf("retry=%v: the hybrid answer was not sent: %v", retry, err)
		}
		if got := r.m.LearnedPath(hex.EncodeToString(phonePub[:])); got != UDP+"://"+phoneAddr {
			t.Fatalf("retry=%v: learned path = %q", retry, got)
		}
	}
}
