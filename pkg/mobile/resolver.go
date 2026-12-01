package mobile

import (
	"context"
	"net"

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
	net.DefaultResolver = &net.Resolver{
		PreferGo: true,
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			var last error
			for _, s := range list {
				c, err := sockmark.Dialer().DialContext(ctx, network, s)
				if err == nil {
					return c, nil
				}
				last = err
			}
			return nil, last
		},
	}
}
