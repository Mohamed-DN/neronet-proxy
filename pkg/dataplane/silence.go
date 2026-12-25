package dataplane

import (
	"net"
	"reflect"
	"time"
	"unsafe"

	"gvisor.dev/gvisor/pkg/tcpip"

	"github.com/sovereign/proxy/v4/third_party/gvisor-tcp/gonet"
)

// EndWhenGone has a connection of Listen end when the device at its other end is gone, or no longer knows it. After idle
// without a word the device is asked, again after every, and with missed questions unanswered reading fails.
//
// Nobody is asked while an answer is on its way: the stack repeats that one for a quarter of an hour. With stuck above zero
// the connection ends after that time instead. This also ends one of a device that is there and takes nothing for as long, so
// it is for services whose devices take every answer at once. The kernel is left as it is.
//
// A phone that changes its line or restarts says goodbye to nothing. The kernel asks by itself; the userspace stack does
// not, and its wrapper offers no way to turn that on: gonet keeps the endpoint to itself. Reading that one field is
// preferred to a fork of wireguard-go's netstack. It reports false, and changes nothing, when the field is not as expected.
func EndWhenGone(c net.Conn, idle, every time.Duration, missed int, stuck time.Duration) bool {
	switch c := c.(type) {
	case *net.TCPConn:
		return c.SetKeepAliveConfig(net.KeepAliveConfig{Enable: true, Idle: idle, Interval: every, Count: missed}) == nil
	case *gonet.TCPConn:
		field := reflect.ValueOf(c).Elem().FieldByName("ep")
		if !field.IsValid() || field.Type() != reflect.TypeFor[tcpip.Endpoint]() || field.IsNil() {
			return false
		}
		ep := *(*tcpip.Endpoint)(unsafe.Pointer(field.UnsafeAddr())) // #nosec G103 -- the type was just checked
		i, e := tcpip.KeepaliveIdleOption(idle), tcpip.KeepaliveIntervalOption(every)
		u := tcpip.TCPUserTimeoutOption(stuck)
		if ep.SetSockOpt(&i) != nil || ep.SetSockOpt(&e) != nil || ep.SetSockOpt(&u) != nil || ep.SetSockOptInt(tcpip.KeepaliveCountOption, missed) != nil {
			return false
		}
		ep.SocketOptions().SetKeepAlive(true)
		return true
	default:
		return false
	}
}
