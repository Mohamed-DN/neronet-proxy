package transport

import (
	"errors"
	"fmt"
	"net"
	"os"
	"testing"

	"golang.zx2c4.com/wireguard/conn"
)

// A read that fails with the "peer gone" news must not reach wireguard-go, which ends the receive loop on it
// (found on a Windows runner: the peer node went deaf after its client restarted).
func TestReceiveKeepsGoingAfterAPeerGoneError(t *testing.T) {
	if isPeerGone(errors.New("x")) {
		t.Fatal("an unknown error counts as peer gone")
	}
	wrapped := &net.OpError{Op: "read", Net: "udp", Err: os.NewSyscallError("wsarecvmsg", peerGoneErrno())}
	if !isPeerGone(wrapped) {
		t.Fatalf("%v is not peer gone", wrapped)
	}

	m := NewMux(Config{}, []string{UDP})
	call := func(err error) (int, error) {
		fn := m.wrapReceive(UDP, func([][]byte, []int, []conn.Endpoint) (int, error) { return 0, err })
		return fn(make([][]byte, 1), make([]int, 1), make([]conn.Endpoint, 1))
	}
	if n, err := call(wrapped); n != 0 || err != nil {
		t.Fatalf("peer gone error reached the receive loop: n=%d err=%v", n, err)
	}
	other := fmt.Errorf("boom")
	if _, err := call(other); !errors.Is(err, other) {
		t.Fatalf("an ordinary error was swallowed: %v", err)
	}
	if _, err := call(net.ErrClosed); !errors.Is(err, net.ErrClosed) {
		t.Fatalf("a closed socket was swallowed: %v", err)
	}
}
