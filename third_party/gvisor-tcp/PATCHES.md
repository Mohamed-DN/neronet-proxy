# gVisor's TCP, as used by NeroNet

Upstream: https://github.com/google/gvisor, the Go module `gvisor.dev/gvisor` at
`v0.0.0-20260224225140-573d5e7127a8`, Apache-2.0 (see LICENSE). `tcp` is its `pkg/tcpip/transport/tcp`,
`internal/tcp` its `pkg/tcpip/internal/tcp`, which `tcp` needs and Go lets nobody else import, and `gonet` its
`pkg/tcpip/adapters/gonet`, which would otherwise link gVisor's own TCP too, 200 kB of the Android app. All other gVisor packages
come from the module, which must stay at this version while this copy does.

Why a copy: a service, an exit and the console's own pages reached through a userspace node end in this TCP, so it
decides how fast a phone reads a file. It offers Reno and CUBIC and no way to add another congestion control from
outside. ADR 0075 has the reasons and the measurements.

## Patches

1. `tcp/measured.go`, `tcp/measured_test.go` are NeroNet's: the congestion control `measured`.
2. `tcp/protocol.go`: its name, `CCMeasured`, among those available. The default is still Reno; `third_party/wireguard-netstack`
   and `pkg/dataplane/egress_stack.go` choose it.
3. `tcp/snd.go`: `initCongestionControl` makes it, and `handleRcvdSegment` tells it of every acknowledgement that moves
   the window, also during a recovery, when gVisor asks a congestion control nothing.
4. The generated `*_autogen.go`: other names for the types. Two types with one name stop the program at its start, and tests
   link gVisor's own TCP as well.
5. The import paths of `internal/tcp` and, in `gonet`, of `tcp`, and the field names in three `header.SACKBlock` values, which `go vet` asks for outside
   gVisor.
6. `tcp/snd.go`, `SetPipe`: with RACK, a segment marked as lost and not sent again is not counted as on its way.
7. `tcp/snd.go`, `timedOut`: from a retransmission timeout until all that was sent before it is acknowledged, a loss that RACK
   finds begins no fast recovery. All of it is sent again anyway. Until then a packet that is lost a second time
   waits for the next timeout, as RFC 6582 and 6675 allow (RFC 8985 would send it sooner), and `Outstanding` can be too high.
8. `tcp/rack.go`, `reorderTimerExpired`: the same.

6 to 8 repair a defect of gVisor's: after a silence, or many packets lost at once, a transfer went on with one packet per round trip.
`TestATransferComesBackAfterASilence` fails without them.

`scripts/ci/check-copied-modules.py`, daily in the security scan, fails when a hole of the module is published and lists the
copied files that changed upstream. Whoever makes a release reads that difference first and takes what repairs something.

To update: copy the three directories from the new version of the module, apply 2 to 8 again, and run
`go test ./third_party/gvisor-tcp/... ./pkg/dataplane`. If gVisor gets BBR or something like it, compare the two with the
same tests and prefer gVisor's.
