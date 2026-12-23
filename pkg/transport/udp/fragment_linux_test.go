package udp

import (
	"net"
	"reflect"
	"syscall"
	"testing"
	"unsafe"

	"golang.org/x/sys/unix"
	"golang.zx2c4.com/wireguard/conn"
)

// The option is set through a field of the bind that is not part of its interface: a new version of the engine that
// renames it must fail here, not in someone's tunnel.
func TestTheTunnelsPacketsMayBeCut(t *testing.T) {
	b := conn.NewStdNetBind()
	if _, _, err := b.Open(0); err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	if !allowFragments(b) {
		t.Fatal("the IPv4 socket was not found")
	}
	field := reflect.ValueOf(b).Elem().FieldByName("ipv4")
	raw, err := (*(**net.UDPConn)(unsafe.Pointer(field.UnsafeAddr()))).SyscallConn()
	if err != nil {
		t.Fatal(err)
	}
	var mode int
	_ = raw.Control(func(fd uintptr) { mode, err = unix.GetsockoptInt(int(fd), unix.IPPROTO_IP, unix.IP_MTU_DISCOVER) })
	if err != nil || mode != unix.IP_PMTUDISC_OMIT {
		t.Fatalf("mode %d, %v", mode, err)
	}
}

// refusing is a bind on a path that takes no batch.
type refusing struct {
	conn.Bind
	sent int
}

func (r *refusing) Send(bufs [][]byte, _ conn.Endpoint) error {
	if len(bufs) > 1 {
		return &net.OpError{Op: "write", Err: syscall.EMSGSIZE}
	}
	r.sent += len(bufs)
	return nil
}

func TestABatchTooBigForThePathGoesOneByOne(t *testing.T) {
	r := &refusing{}
	if err := (&bind{Bind: r}).Send(make([][]byte, 5), nil); err != nil || r.sent != 5 {
		t.Fatalf("%d of 5 sent, %v", r.sent, err)
	}
}
