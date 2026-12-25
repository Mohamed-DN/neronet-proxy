package bridge

import (
	"net"
	"syscall"
	"testing"
	"testing/synctest"
	"time"
)

// busyListener has no file number left for a new connection until it is closed.
type busyListener struct {
	net.Listener
	tries  int
	closed chan struct{}
}

func (l *busyListener) Accept() (net.Conn, error) {
	select {
	case <-l.closed:
		return nil, net.ErrClosed
	default:
	}
	l.tries++
	return nil, &net.OpError{Op: "accept", Err: syscall.EMFILE}
}

func (l *busyListener) Close() error {
	close(l.closed)
	return nil
}

func TestSOCKS5WaitsBetweenFailedAccepts(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := &busyListener{closed: make(chan struct{})}
		s := &SOCKS5Server{listener: l}
		go s.serve()
		time.Sleep(10*time.Second + time.Millisecond)
		synctest.Wait()
		if l.tries < 10 || l.tries > 20 {
			t.Fatalf("%d tries in 10 seconds, want a growing pause of at most a second", l.tries)
		}
		_ = s.Close()
		time.Sleep(time.Second) // the loop ends after its last pause, or synctest reports it
	})
}
