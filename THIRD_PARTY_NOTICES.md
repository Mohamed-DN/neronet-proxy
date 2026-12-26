# Third-party code

Code copied into this repository from other projects. Each directory keeps the upstream
licence and every file keeps its original copyright header. Carved code is not edited by
hand: `scripts/thirdparty/carve.sh` reproduces it from a pinned upstream commit, rewriting
import paths and applying the patches in `scripts/thirdparty/patches/<project>/`, each of
which fixes an upstream defect and says which and why.

| Directory | Upstream | Commit | Licence | Packages | Used by a binary |
|---|---|---|---|---|---|
| `third_party/tailscale` | https://github.com/tailscale/tailscale (module `tailscale.com`) | `7d96cf5a62efb0c2f7b0414a81a650ab247ee927` | BSD-3-Clause, plus `PATENTS` | `derp`, `derp/derphttp`, `derp/derpserver`, `net/stun`, `disco` and their dependency closure (see `CARVE_MANIFEST.txt`) | **No.** Carved and tested, not yet wired into `cmd/sovereign-node` or `cmd/sovereign-derp-relay`, which use `pkg/derp`. |
| `third_party/amneziawg-go` | https://github.com/amnezia-vpn/amneziawg-go | tag `v3.1.20261116` (`08fe3d33bbb116be09a6183d02609311b8b0c9e8`), unmodified | MIT | see its `PATCHES.md` | Yes, with the `awg` build tag: `cmd/sovereign-node`. |
| `third_party/tailscale-wireguard-go` | https://github.com/tailscale/wireguard-go | `037db92a21ff029fdd609d7e321392f19c387e08` | MIT; the assembly in `tsasm` is BSD-3-Clause (its files carry the text) | `device` and what it needs, see its `PATCHES.md` | **Yes.** The WireGuard engine of every node. |
| `third_party/gvisor-tcp` | https://github.com/google/gvisor (module `gvisor.dev/gvisor`) | `v0.0.0-20260224225140-573d5e7127a8` | Apache-2.0 | `pkg/tcpip/transport/tcp`, `pkg/tcpip/internal/tcp`, `pkg/tcpip/adapters/gonet`, changed as its `PATCHES.md` says | **Yes.** TCP of every userspace node. |
| `third_party/wireguard-netstack` | https://git.zx2c4.com/wireguard-go (module `golang.zx2c4.com/wireguard`) | `v0.0.0-20261024220952-b3bc704ef0ee` | MIT | `tun/netstack`, changed as its `PATCHES.md` says | **Yes.** The network stack of every userspace node. |
| `pkg/desk/web/novnc` | https://github.com/novnc/noVNC, npm package `@novnc/novnc` 1.7.0 (`sha512-ucEJOx4T2avIRCleodk7YobZj5O2Ga2AeLfQ69A/yjG9HHba2+PDgwSkN3FttrmG+70ZGx21sElNFouK13RzyA==`) | tag `v1.7.0` | MPL-2.0; `vendor/pako` is MIT, `core/crypto/des.js` BSD-style | `core` and `vendor`, unchanged | **Yes.** `cmd/neronet-desk` serves it to the browser. |

The two WireGuard engines, gVisor's TCP and the network stack are not carved by the script: their
`PATCHES.md` says what each carries and how to update it.

## Status

The transport adapter in `internal/derpwire` uses `tailscale.com v1.102.5`
(upstream commit `5fb2a81b065b0a0bbbfc67ab20a0d9c6a1108115`) through Go modules.
It uses the DERP wire client/server and private-key proof with NeroNet admission;
it does not use a Tailscale control plane. The module is pinned independently of
the older, unused carve below. The upstream BSD notice is retained in
`licenses/tailscale-v1.102.5.txt` and must accompany binary distributions.

The app's TPM key store uses `github.com/google/go-tpm` v0.9.8 (Apache-2.0) through Go
modules, unmodified.

The Tailscale packages were carved to replace the relay and endpoint-discovery code in
`pkg/derp` and `pkg/nat`. That integration has not been done, so today they add code and
tests but no behaviour. CI runs their upstream tests separately from the project's race
suite.

Patches applied to the Tailscale carve:

- `0001-derpserver-test-count-packets-enqueued-after-pong.patch`: the upstream test
  `TestWriterFloodDoesNotStarveControlFrames` measured its bound in sequence numbers,
  which the queue's drop-oldest policy inflates, and failed about one run in ten with
  the writer behaving correctly. The patch measures the same bound in packets.

To refresh the carve against a newer upstream commit:

```sh
sh scripts/thirdparty/carve.sh tailscale <path-to-tailscale-clone> --commit <sha>
```
