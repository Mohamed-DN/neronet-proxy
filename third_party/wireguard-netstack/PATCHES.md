# wireguard-go's userspace network stack, as used by NeroNet

Upstream: https://git.zx2c4.com/wireguard-go, `tun/netstack/tun.go` of the Go module `golang.zx2c4.com/wireguard` at
`v0.0.0-20261024220952-b3bc704ef0ee`, MIT (see LICENSE). The examples are left out.

It builds its gVisor stack itself and takes no other TCP, so it is copied for one change: it imports
`third_party/gvisor-tcp/tcp` instead of gVisor's, and its connections use the congestion control `measured` (ADR 0072).
`Net.SetCongestionControl` chooses another one, which only the tests do.

To update: copy the file from the new version and apply the change again.
