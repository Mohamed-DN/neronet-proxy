package derpwire

import (
	"errors"
	"net"

	"github.com/sovereign/proxy/v4/pkg/nat"
)

// ServeSTUN tells whoever asks which address and port the question came from (RFC 8489), until the socket is closed. A
// node asks from the socket WireGuard uses, and so learns where its router lets a peer in.
//
// A question shorter than its answer is dropped, so a forged source address gains an attacker nothing. The node pads its
// questions; a stock STUN client is not served.
func ServeSTUN(pc net.PacketConn) error {
	buf := make([]byte, 1500)
	for {
		n, from, err := pc.ReadFrom(buf)
		if errors.Is(err, net.ErrClosed) {
			return nil
		}
		if err != nil {
			continue // one bad datagram, or an ICMP answer to an earlier one
		}
		if answer := stunAnswer(buf[:n], from); answer != nil {
			_, _ = pc.WriteTo(answer, from)
		}
	}
}

func stunAnswer(question []byte, from net.Addr) []byte {
	udp, ok := from.(*net.UDPAddr)
	if !ok {
		return nil
	}
	m, err := nat.DecodeSTUN(question)
	if err != nil || m.Type != nat.STUNBindingRequest {
		return nil
	}
	reply := &nat.STUNMessage{
		Type: nat.STUNBindingResponse, MagicCookie: nat.STUNMagicCookie, TransactionID: m.TransactionID,
		Attributes: map[uint16][]byte{},
	}
	reply.SetXORMappedAddress(udp)
	answer := reply.Encode()
	if len(answer) > len(question) {
		return nil
	}
	return answer
}
