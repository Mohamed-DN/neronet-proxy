# ADR 0063: Which VPN Protocols NeroNet Speaks, and Which It Does Not

- Status: Accepted
- Date: 2026-12-24
- Extends [ADR 0036](0036-user-selectable-access-methods.md) and [ADR 0022](0022-modular-transports.md)

## Context

NeroNet was meant to offer WireGuard, AmneziaWG, VLESS, OpenVPN and the other well-known open source protocols. A
protocol is worth its cost only if it passes a network the others do not. Each one is another program facing the
internet, another set of keys and another client app to explain.

The networks changed in 2026 as well. AmneziaWG 2.0 was studied and blocked at large scale in Russia in June and July;
its authors answered with version 3 (July) and 3.1 (August).

## Decision

| Method | State | The network it is for |
|---|---|---|
| WireGuard over UDP | yes, the default | Every normal network |
| WireGuard inside HTTPS on TCP 443 (`wireguard-wss`) | yes | Offices, hotels and schools that let only web traffic out |
| AmneziaWG (`amneziawg`), generation 3 | yes, raised from 2.0 | Networks that recognise and block WireGuard |
| VLESS + REALITY (`vless-reality`) | yes, off until the operator sets it up | Heavy censorship, with active probing |
| OpenVPN | no | Passes nothing that the four above do not |
| IKEv2/IPsec | no | Its only gain is needing no app; blocked more easily than WireGuard |
| Hysteria2, TUIC, MASQUE | not now | QUIC on UDP, which the hardest networks throttle or block first |

### AmneziaWG 3

1. The engine is upstream `v3.1.20261116`, unmodified. Our race fix is gone because upstream no longer needs it.
2. New parameter sets are of generation 3: a random header protection key per organisation, message headers 1 to 4
   (the key hides them), and 32 to 128 bytes of padding inside the encrypted part. Without the key the gateway answers
   nothing.
3. **Sets already in use stay valid.** The engine speaks 2.0 when the new values are absent. The console says that a
   newer generation is ready, and an administrator moves to it by making new parameters, after which the devices import
   their profile again. Nothing changes under a working device.
4. A gateway announces `awg-v3`. While one AmneziaWG gateway of the organisation does not, new sets are of generation
   2, and a gateway is never sent a set it cannot run.
5. Left out on purpose: `RandomTrailers`, which is reported to collapse throughput; `DisableCookies`, which
   removes WireGuard's protection against floods; and fixed `I1` to `I5` packets, since the same ones on every
   installation would be a signature.
6. An app of generation 2 refuses a generation 3 profile instead of connecting badly.

### One way in for every method

A packet from an AmneziaWG device was handled by its own copy of the entry code, without the internet exit and without
mesh names, so such a device could reach the mesh but neither browse through an exit nor use names. There is one entry
now: WireGuard, AmneziaWG and VLESS devices pass through the same names, exit, forwarding, access rules, decoys and home
networks ([ADR 0061](0061-whole-home-networks.md)).

### VLESS + REALITY and post-quantum

REALITY answers with the key exchange its fallback site agrees to. **With a site that supports X25519MLKEM768 the
session is hybrid; with another it is X25519 only.** Measured on the wire, and a test keeps watching it. The proof that
the server is ours stays classical (X25519), so this protects recorded traffic, not identity. Check a site before
choosing it, with OpenSSL 3.5 or newer:

    openssl s_client -connect example.com:443 -groups X25519MLKEM768 </dev/null 2>/dev/null | grep -i "group"

VLESS Encryption, Xray's own post-quantum layer, is not used: with such a site it adds nothing against recording, and
apps built on sing-box do not support it.

Xray stays at `v26.11.9`. `v26.12.22` was one day old at this date and none of its fixes touches this configuration.
It does refuse the older way of writing an outbound, so the gateway now writes the form both accept. Clients of both
versions were tried against the terminator. Changing the form restarts Xray once at the first update.

### Why not OpenVPN

Its handshake is recognised easily and at scale ("OpenVPN is Open to VPN Fingerprinting", USENIX Security 2022),
Mullvad removed it in January 2026, and it would bring a certificate authority and a privileged terminator to maintain.
TCP and port 443, its strong points, are covered by `wireguard-wss`. It comes back only if somebody needs an appliance
that speaks nothing else.

### Why not Hysteria2, TUIC or MASQUE now

They are fast on lossy lines, but they need UDP. Where UDP passes, WireGuard or AmneziaWG passes too; where it does
not, they do not either. MASQUE is the one to look at again when measurements show a network that needs it.

## Consequences

- The header protection key is one per organisation. It hides the traffic from outsiders, not from a member, nor from
  somebody who left and kept a profile, until an administrator makes new parameters. It protects no content: each
  device's own keys do that.
- **At the update, AmneziaWG devices with an exit chosen start to use it.** Until then the choice was shown and had no
  effect.
- Tests run the clients' own programs: `scripts/dev/test-amneziawg.sh` (amneziawg-go and awg-quick, current and
  generation 2), `scripts/dev/test-vless.sh` (Xray), and the overlay scenario `wss443` (wstunnel and wg-quick). CI runs
  all three. The phone apps were not tried.
- Update the gateway before making new AmneziaWG parameters. The console enforces it.
- No method is guaranteed to pass every censor, and a disguise needs updating as the censors learn.
