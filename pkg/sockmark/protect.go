package sockmark

import (
	"errors"
	"fmt"
	"runtime"
	"sync/atomic"
	"syscall"
)

// A Protector keeps one socket out of the tunnel. On Android it is VpnService.protect: the node's own sockets
// (the control plane, the relays, WireGuard's UDP port) must not be routed into the tunnel they carry, and
// the system has no packet mark an ordinary app may set. It reports whether the socket was protected.
type Protector func(fd int) bool

var protector atomic.Pointer[Protector]

// SetProtector makes every socket opened through this package from now on pass through p; nil removes it.
func SetProtector(p Protector) {
	if p == nil {
		protector.Store(nil)
		return
	}
	protector.Store(&p)
}

// ErrNotProtected is what a socket gets when the protector refused it. The socket is not used: one that
// could loop into its own tunnel is worse than one that does not open.
var ErrNotProtected = errors.New("sockmark: the system did not protect the socket from the tunnel")

func protect(c syscall.RawConn) error {
	p := protector.Load()
	if p == nil {
		return nil
	}
	ok := false
	if err := c.Control(func(fd uintptr) { ok = (*p)(int(fd)) }); err != nil {
		return err
	}
	if !ok {
		return ErrNotProtected
	}
	return nil
}

// socketPeeker is what wireguard-go's UDP bind offers on Android: the descriptors of its two sockets.
type socketPeeker interface {
	PeekLookAtSocketFd4() (int, error)
	PeekLookAtSocketFd6() (int, error)
}

// ProtectBind protects the sockets a WireGuard UDP bind has just opened. With no protector it does nothing.
// On Android a bind that cannot show its sockets is an error (the packets would go into the tunnel); elsewhere
// a protector means nothing, and a bind without the methods is left as it is.
func ProtectBind(bind any) error {
	p := protector.Load()
	if p == nil {
		return nil
	}
	return ProtectBindWith(*p, bind)
}

// ProtectBindWith is ProtectBind for a tunnel that has a protector of its own.
func ProtectBindWith(p Protector, bind any) error {
	sp, ok := bind.(socketPeeker)
	if !ok {
		if runtime.GOOS == "android" {
			return errors.New("sockmark: the UDP bind cannot show its sockets, so they cannot be protected")
		}
		return nil
	}
	protected := 0
	for _, peek := range []func() (int, error){sp.PeekLookAtSocketFd4, sp.PeekLookAtSocketFd6} {
		fd, err := peek()
		if err != nil || fd < 0 {
			// A family the bind did not open (an IPv6-less phone) has no socket to protect.
			continue
		}
		if !p(fd) {
			return ErrNotProtected
		}
		protected++
	}
	if protected == 0 {
		return fmt.Errorf("sockmark: the UDP bind has no socket open")
	}
	return nil
}
