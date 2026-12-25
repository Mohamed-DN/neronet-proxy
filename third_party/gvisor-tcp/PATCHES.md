# gVisor's TCP, as used by NeroNet

Upstream: https://github.com/google/gvisor, the Go module `gvisor.dev/gvisor` at
`v0.0.0-20260224225140-573d5e7127a8`, Apache-2.0 (see LICENSE). `tcp` is its `pkg/tcpip/transport/tcp` and
`internal/tcp` its `pkg/tcpip/internal/tcp`, which the other one needs and Go lets nobody else import. All other gVisor
packages come from the module, which must stay at this version while this copy does.

Why a copy: a service, an exit and the console's own pages reached through a userspace node end in this TCP, so it
decides how fast a phone reads a file. It offers Reno and CUBIC and no way to add another congestion control from
outside. ADR 0072 has the reasons and the measurements.

## Patches

1. `tcp/measured.go`, `tcp/measured_test.go` are NeroNet's: the congestion control `measured`.
2. `tcp/protocol.go`: its name, `CCMeasured`, among those available. The default is still Reno; `third_party/wireguard-netstack`
   and `pkg/dataplane/egress_stack.go` choose it.
3. `tcp/snd.go`: `initCongestionControl` makes it, and `handleRcvdSegment` tells it of every acknowledgement that moves
   the window, also during a recovery, when gVisor asks a congestion control nothing.
4. The generated `*_autogen.go`: other names for the types. gVisor's own TCP is still linked, because its `gonet`
   package imports it, and two types with one name stop the program at its start.
5. The import path of `internal/tcp`, and the field names in three `header.SACKBlock` values, which `go vet` asks for outside
   gVisor.

To update: copy the two directories from the new version of the module, apply 2 to 5 again, and run
`go test ./third_party/gvisor-tcp/... ./pkg/dataplane`. If gVisor gets BBR or something like it, compare the two with the
same tests and prefer gVisor's.
