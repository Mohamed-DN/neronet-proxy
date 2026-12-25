package mobile

import (
	"context"
	"net"
	"sync/atomic"

	"github.com/sovereign/proxy/v4/pkg/sockmark"
)

// installResolver makes the node's own lookups go to servers, through sockets kept out of the tunnel. Go reads
// /etc/resolv.conf, which Android does not have, and falls back to a resolver on the phone itself that is not
// there. With no servers the resolver is left as it is.
func installResolver(servers []string) {
	if len(servers) == 0 {
		return
	}
	list := append([]string(nil), servers...)
	for i, s := range list {
		if _, _, err := net.SplitHostPort(s); err != nil {
			list[i] = net.JoinHostPort(s, "53")
		}
	}
	var first atomic.Int64 // which of them is asked first
	net.DefaultResolver = &net.Resolver{
		PreferGo: true,
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			var last error
			start := first.Load()
			for i := range list {
				at := start + int64(i)
				c, err := sockmark.Dialer().DialContext(ctx, network, list[at%int64(len(list))])
				if err != nil {
					last = err
					continue
				}
				if udp, ok := c.(*net.UDPConn); ok {
					return &resolverConn{UDPConn: udp, silent: func() { first.CompareAndSwap(start, at+1) }}, nil
				}
				return c, nil
			}
			return nil, last
		},
	}
}

// resolverConn is one question to one server. Dialling a UDP server never fails, so a server that is not there shows
// only when no answer comes: the next question, which Go asks by itself, then goes to the next one.
type resolverConn struct {
	*net.UDPConn
	silent func()
}

func (c *resolverConn) Read(b []byte) (int, error) {
	n, err := c.UDPConn.Read(b)
	if err != nil {
		c.silent()
	}
	return n, err
}
