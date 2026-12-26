# The netstack package of wireguard-go, as used by NeroNet

Upstream: https://git.zx2c4.com/wireguard-go, module `golang.zx2c4.com/wireguard`, version
`v0.0.0-20261024220952-b3bc704ef0ee`, directory `tun/netstack`, MIT (see LICENSE). Only `tun.go` is
here. Everything else of the module is used unmodified.

## Patches

Closing the device while connections still use it:

1. Upstream closes the channel that carries outgoing packets, and a connection that sends at that
   moment writes to a closed channel: the whole program ends with a panic. Here a second channel,
   `closed`, ends readers and senders, and the packet channel itself is never closed.
2. Upstream closes the stack first. A connection that waits for a reader holds a lock that closing
   the stack needs, so with nobody reading any more `Close` never returned. Here `closed` comes first.
3. A second `Close` does nothing.

`TestCloseUnderTraffic` and `TestCloseDoesNotWaitForAPacketNobodyReads` in `pkg/dataplane` fail
without 1 to 3.

Another TCP:

4. It imports `third_party/gvisor-tcp/tcp` and its `gonet` instead of gVisor's, and its connections use the congestion control
   `measured` (ADR 0075). Upstream builds its gVisor stack itself and takes no other TCP.
   `Net.SetCongestionControl` chooses another one, which only the tests do.

## Updating

`scripts/ci/check-copied-modules.py`, daily in the security scan, fails when a hole of the module is published and lists the
copied files that changed upstream. Whoever makes a release reads that difference first and takes what repairs something.

Copy `tun.go` of the version that go.mod names, apply the changes marked above again, run
`go test -race -run Close -count=5 ./pkg/dataplane`, and change the version here and in
THIRD_PARTY_NOTICES.md. When upstream has repaired both, 4 still needs this
directory.
