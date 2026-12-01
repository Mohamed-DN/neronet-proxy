package sockmark

import (
	"context"
	"errors"
	"net"
	"runtime"
	"sync/atomic"
	"testing"
)

func TestEverySocketOpenedThroughThePackageIsProtected(t *testing.T) {
	var seen atomic.Int32
	SetProtector(func(fd int) bool {
		if fd <= 0 {
			t.Errorf("protect got descriptor %d", fd)
		}
		seen.Add(1)
		return true
	})
	defer SetProtector(nil)

	tl, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer tl.Close()
	go func() {
		if c, _ := tl.Accept(); c != nil {
			c.Close()
		}
	}()
	c, err := Dialer().DialContext(context.Background(), "tcp4", tl.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	c.Close()
	u, err := ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	u.Close()
	if seen.Load() != 2 {
		t.Errorf("protect was called %d times for 2 sockets", seen.Load())
	}
}

func TestASocketTheSystemWillNotProtectIsNotOpened(t *testing.T) {
	SetProtector(func(int) bool { return false })
	defer SetProtector(nil)
	tl, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer tl.Close()
	if _, err := Dialer().DialContext(context.Background(), "tcp4", tl.Addr().String()); !errors.Is(err, ErrNotProtected) {
		t.Errorf("dial: %v, want ErrNotProtected", err)
	}
	if _, err := ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)}); !errors.Is(err, ErrNotProtected) {
		t.Errorf("listen: %v, want ErrNotProtected", err)
	}
}

type fakeBind struct {
	fd4, fd6 int
	err6     error
}

func (b fakeBind) PeekLookAtSocketFd4() (int, error) { return b.fd4, nil }
func (b fakeBind) PeekLookAtSocketFd6() (int, error) { return b.fd6, b.err6 }

func TestAUDPBindHasBothItsSocketsProtected(t *testing.T) {
	var got []int
	SetProtector(func(fd int) bool { got = append(got, fd); return true })
	defer SetProtector(nil)
	if err := ProtectBind(fakeBind{fd4: 7, fd6: 8}); err != nil || len(got) != 2 || got[0] != 7 || got[1] != 8 {
		t.Errorf("both: %v %v", got, err)
	}
	got = nil
	if err := ProtectBind(fakeBind{fd4: 7, fd6: -1, err6: errors.New("no IPv6")}); err != nil || len(got) != 1 {
		t.Errorf("a phone with no IPv6 socket: %v %v", got, err)
	}
	if err := ProtectBind(fakeBind{fd4: -1, fd6: -1, err6: errors.New("none")}); err == nil {
		t.Error("a bind with no socket at all was accepted")
	}
	SetProtector(func(int) bool { return false })
	if err := ProtectBind(fakeBind{fd4: 7, fd6: 8}); !errors.Is(err, ErrNotProtected) {
		t.Errorf("refused: %v", err)
	}
}

func TestABindThatCannotShowItsSocketsIsAnErrorOnlyOnAndroid(t *testing.T) {
	SetProtector(func(int) bool { return true })
	defer SetProtector(nil)
	err := ProtectBind(struct{}{})
	if runtime.GOOS == "android" && err == nil {
		t.Error("on Android the sockets would go into the tunnel")
	}
	if runtime.GOOS != "android" && err != nil {
		t.Errorf("a protector means nothing off Android: %v", err)
	}
	SetProtector(nil)
	if err := ProtectBind(struct{}{}); err != nil {
		t.Errorf("no protector, no check: %v", err)
	}
}
