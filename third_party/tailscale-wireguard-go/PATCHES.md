# Tailscale's wireguard-go, as used by NeroNet

Upstream: https://github.com/tailscale/wireguard-go, commit
`037db92a21ff029fdd609d7e321392f19c387e08` (16 December 2026), MIT (see LICENSE, Copyright
WireGuard LLC). It is a fork of https://git.zx2c4.com/wireguard-go with a hybrid
X25519 + ML-KEM-768 handshake (`Noise_IKhfs+psk2`), which the original does not have. ADR 0050
says why it was chosen.

Only what the mesh device imports is here, without tests: conn, device, ipc, ratelimiter,
replay, rwcancel, tai64n, tsasm, tun. Left out: the command, `conn/bindtest`, `tun/netstack`,
`tun/tuntest`, the generators of the assembly (`tun/generate_amd64.go`, `tsasm/arm/regen`).
The root go.mod `replace` points here so the patches below apply. Every other module that builds
`pkg/dataplane` needs the same line (`clients/android/gomobile` has it); without it that package does not compile. NeroNet uses only the `device`
package's behaviour; interfaces, sockets and the network stack stay on the original module
(`pkg/dataplane/engine.go` translates between the two).

## Patches

1. `device/peer.go`, `device/receive.go`: roaming, restored. The original answers a peer at the
   source address of its last authenticated packet (`Peer.SetEndpointFromPacket`, called after a
   verified initiation, a verified response, and an authenticated data packet). This fork removed
   that, because Tailscale's own socket layer tracks addresses. Without it a peer with no
   configured address (every phone, every node behind NAT) is never answered, and one that changes
   network is lost. The function and its four calls are the original's, in the original's
   places; only the name of the field that holds the endpoint differs. Measured: without the patch
   `TestAStockWireGuardClientConnectsAndRoams` and the mesh DNS tests in `pkg/dataplane` time out.
   Left out: the original's per-peer switch that pins a configured address
   (`DisableSomeRoamingForBrokenMobileSemantics`), which nothing in NeroNet calls.
2. `device/timers.go`, `device/receive.go`, `device/peer.go`, `device/uapi.go`: the kind of the last
   completed handshake. `last_handshake_hybrid=true` follows `last_handshake_time_nsec` in the UAPI
   output when that handshake was hybrid. `Device.SetSessionStateFunc` reports a session when its
   keys are derived, which on the answering end is before the other end has proved that it has the
   same ones, so it would call a session hybrid that never carries a packet.
3. `device/peer.go`: `tx_bytes` leaves out the bytes reserved in front of each packet, which are not
   sent. The original counts what is sent.
4. `device/noise-protocol.go`: a hybrid initiation is answered in kind also when the peer is not set to
   `hybrid`. The original refuses it. The two ends of a NeroNet pair hear of each other's ability from
   heartbeats seconds apart, and had no tunnel in between. A classical initiation to a peer that is set
   to `hybrid` is refused as before. The original's own test of the refusal, `TestHybridInitiatorOnly`
   (not copied here), fails on purpose with this patch.
5. `device/timers.go`, `device/send.go`, `device/peer.go`, `device/constants.go`: handshakes that cross. When both
   ends start one at once, each drops its own to answer the other's and then refuses the answer to its own, so neither
   has a session until one starts again after five seconds. The end with the lower key now starts again after half a
   second, unless a packet proved the session before. Measured with `TestHandshakesThatCrossDoNotDelayTheTunnel`:
   5.0 to 5.3 s without the patch, under 0.8 s with it. Nothing changes on the wire, so a stock WireGuard at the
   other end is served as before.
6. `device/noise-protocol.go`, `device/peer.go`, `device/uapi.go`: `Peer.SetNeighbourPresharedKeys`. NeroNet changes a
   pair's pre-shared key by the clock (`pkg/crypto/pskepoch`), and the two ends never do it at the same instant. An
   answer made with the neighbouring key was refused, and the next try came after 5 seconds. Now the end that started
   the handshake also tries the keys it was given here. That is for keys made from the epoch only: a phone's own
   pre-shared key gets no neighbours, and setting any key drops those there were. The hybrid part of the handshake is as it
   was. Nothing changes on the wire, and the answering end needs no
   patch. Measured with `TestTunnelsStartWhileTheKeyChanges`: 5.1 to 5.3 s without the patch, a few milliseconds
   with it.

To update: copy the same directories from the new commit, delete the tests and the directories
named above, re-apply the patches, compare `device/` with the previous copy, and run
`go test -race ./pkg/dataplane ./pkg/transport ./pkg/meshnode`. If the original wireguard-go gains
a post-quantum handshake of its own, prefer it and delete this directory.
