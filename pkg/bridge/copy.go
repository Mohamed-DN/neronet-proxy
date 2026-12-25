package bridge

import (
	"context"
	"io"
	"net"
	"sync/atomic"
	"time"
)

// halfClosedIdle is how long a connection that one side has finished with is kept while the other sends nothing.
const halfClosedIdle = 2 * time.Minute

// copyBoth copies between client and outbound until both directions have finished. A side that has finished sending
// still gets the rest of the answer: a request is often ended by closing that half. It returns early when ctx ends, on
// an error, and when what is left stays silent for idle; the caller then closes both.
func copyBoth(ctx context.Context, client, outbound net.Conn, idle time.Duration, sent, received func(int64)) error {
	var moved atomic.Int64
	type end struct {
		dst net.Conn
		err error
	}
	ends := make(chan end, 2)
	one := func(dst, src net.Conn, count func(int64)) {
		n, err := io.Copy(countingWriter{dst, &moved}, src)
		count(n)
		ends <- end{dst, err}
	}
	go one(outbound, client, sent)
	go one(client, outbound, received)

	select {
	case <-ctx.Done():
		return ctx.Err()
	case first := <-ends:
		half, can := first.dst.(interface{ CloseWrite() error })
		if first.err != nil || !can || half.CloseWrite() != nil {
			return nil
		}
	}
	silent := time.NewTicker(idle)
	defer silent.Stop()
	for before := moved.Load(); ; {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ends:
			return nil
		case <-silent.C:
			now := moved.Load()
			if now == before {
				return nil
			}
			before = now
		}
	}
}

type countingWriter struct {
	net.Conn
	moved *atomic.Int64
}

func (w countingWriter) Write(b []byte) (int, error) {
	n, err := w.Conn.Write(b)
	w.moved.Add(int64(n))
	return n, err
}
