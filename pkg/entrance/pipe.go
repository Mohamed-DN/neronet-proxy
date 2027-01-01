package entrance

import (
	"errors"
	"io"
	"net"
	"os"
	"sync"
	"sync/atomic"
	"time"
)

// Idle is how long two ends may say nothing at all, in either direction. A browser that stops a film in the middle, or a
// WebSocket, says something well before that.
const Idle = 5 * time.Minute

const copyBuffer = 16 << 10

// Pipe passes bytes between two connections until both have said everything, one of them fails, or neither says anything
// for idle. An end that has finished speaking still hears the other one. Both are closed afterwards.
func Pipe(a, b net.Conn, idle time.Duration) {
	var last atomic.Int64
	said := func() { last.Store(time.Now().UnixNano()) }
	said()
	silent := func() bool { return time.Since(time.Unix(0, last.Load())) >= idle }
	pass := func(to, from net.Conn) {
		buffer := make([]byte, copyBuffer)
		for {
			_ = from.SetReadDeadline(time.Now().Add(idle))
			n, err := from.Read(buffer)
			if n > 0 {
				said()
				for rest := buffer[:n]; len(rest) > 0; {
					_ = to.SetWriteDeadline(time.Now().Add(idle))
					written, failed := to.Write(rest)
					if written > 0 {
						said()
					}
					rest = rest[written:]
					if failed != nil && (!errors.Is(failed, os.ErrDeadlineExceeded) || silent()) {
						_ = a.Close()
						_ = b.Close()
						return
					}
				}
			}
			if err == nil || errors.Is(err, os.ErrDeadlineExceeded) && !silent() {
				continue
			}
			if half, ok := to.(interface{ CloseWrite() error }); ok && errors.Is(err, io.EOF) && half.CloseWrite() == nil {
				return
			}
			_ = a.Close()
			_ = b.Close()
			return
		}
	}
	var both sync.WaitGroup
	both.Go(func() { pass(a, b) })
	both.Go(func() { pass(b, a) })
	both.Wait()
	_ = a.Close()
	_ = b.Close()
}
