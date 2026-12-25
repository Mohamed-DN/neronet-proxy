# ADR 0050: Nodes use a hybrid post-quantum handshake with every node that can

Status: accepted. 22 December 2026. Replaces the Rosenpass plan of [ADR 0008](0008-wireguard-data-plane-transport.md)
and [ADR 0020](0020-data-plane.md), section 7.

## Context

WireGuard's handshake is X25519. Whoever records the traffic today and can break X25519 later reads
it. That is the one post-quantum risk a later fix cannot repair, so it comes first. The rotating
pre-shared key of `pkg/crypto/pskepoch` does not help: it is derived from the same X25519 keys.

ML-KEM is young. A replacement of X25519 by ML-KEM would trade one single point of failure for
another, so both are used and both have to fall.

## What the threat model covers

| Attacker | Before | Now |
|---|---|---|
| Records traffic between two nodes, breaks X25519 later | reads it | does not, unless ML-KEM-768 falls too |
| Records traffic, breaks ML-KEM-768 later | not relevant | does not read it, unless X25519 falls too |
| Changes the netmap or strips the capability | not relevant | gets a classical session between nodes with `preferred`; none with `required`, except between two nodes that both serve profile devices without a signed device list (below) |
| Runs the console | adds devices of its own | the same: it can still add a stock WireGuard device, which is classical with a pre-shared key |
| Alters handshake messages on the way | no session | no session: both kinds authenticate the whole exchange |
| Can break X25519 today, in real time | impersonates a node | still impersonates a node |

The last row is the limit of this decision: identity stays X25519. Most signatures are classical too
(see "What stays classical").

## What was compared

| | Tailscale's `wireguard-go` fork | Rosenpass beside WireGuard | Own ML-KEM exchange into the pre-shared key slot | Wait for WireGuard |
|---|---|---|---|---|
| Key exchange | X25519 + ML-KEM-768 inside the Noise handshake (`IKhfs+psk2`) | Classic McEliece + Kyber, supplies a pre-shared key | ML-KEM through the console or the tunnel | under investigation, no date |
| Who has looked at it | written and reviewed at Tailscale, in use there | published analysis; NetBird moved away from it | nobody but us | the WireGuard author |
| New protocol of ours | none | none | yes | none |
| New process or port | none | a second daemon or library and its own UDP exchange | none | none |
| Every session has fresh post-quantum secrets | yes | every two minutes | depends on us | not known |
| Cost | two larger handshake packets; a second copy of the engine in the tree | a Rust component on every platform | small | none |

## Decision

**The mesh device runs on Tailscale's fork** (`third_party/tailscale-wireguard-go`, MIT). Only its
`device` package is used. Interfaces, sockets, the filter and the Mux stay on the original packages,
and `pkg/dataplane/engine.go` translates between the two. The patches are in the directory's
`PATCHES.md`; the important one restores roaming, which the fork removed. Profile devices on
AmneziaWG keep their own engine.

**The control plane matches, the node enforces.** A node announces `hybrid-kex-v1`. The netmap
marks a peer with `hybrid_handshake` only when both ends announced it, and leaves the field out
otherwise, so older nodes see the document they know. The engine is told the kind per peer. A peer
marked hybrid is never asked for, or given, a classical handshake. A peer not marked yet that asks
for a hybrid one gets it: that only makes the session stronger. There is no negotiation on the wire
that could be steered.

**The operator can insist.** `SOVEREIGN_POST_QUANTUM` (`-post-quantum`):

| Value | A node that can | A node that cannot |
|---|---|---|
| `preferred` (default) | hybrid | classical |
| `required` | hybrid | no tunnel |
| `off` | classical | classical |

The netmap also says which entries are stock WireGuard devices ("profiles"), whose handshake is classical, and
it could call a node one. So with `required` a node has no profile device either, unless somebody other
than the control plane vouches for them:

- `SOVEREIGN_POST_QUANTUM_PROFILES=true` (`-post-quantum-profiles`): the operator says this node, a gateway,
  serves such devices. Two nodes that both have it can still be told that the other is a profile and then
  meet classically, with the pre-shared key the netmap gives them. Set it on gateways only.
- The owner's signed device list ([ADR 0047](0047-signed-device-list.md)), when the node enforces it. The list
  states the kind of each device, so this closes the case above.

The log of each applied netmap counts the refused devices. A profile without a pre-shared key is refused in every mode.
A node with `required` does not start with VLESS + REALITY configured, whose key exchange is classical.
It also refuses a console, and a `wss://` relay, that does not agree on TLS 1.3 with ML-KEM: the netmap carries
pre-shared keys. Behind a reverse proxy that cannot do it the node registers nowhere and logs a TLS handshake
failure. Plain http is accepted only for a console on the same machine, whatever `SOVEREIGN_ALLOW_INSECURE_CONTROL` says. An unknown value stops the node: a typo
in `required` must not start a node that accepts less. A node set to `off` announces nothing and asks for nothing, but
still answers a peer that insists on hybrid.

**One switch for everybody (25 December 2026).** Settings, "Protection from quantum computers", says which devices with our own
program cannot do the hybrid handshake yet, and "Only connections protected this way" leaves the pairs that cannot out of both
netmaps. It asks before it cuts off a device, needs nothing on any device and holds for old ones too. It is the console's word: a
console that somebody took over can switch it off again, so `required` on a node stays the setting that nobody else can lift.
Stock WireGuard devices are not concerned, and neither are the console's own link and the relays.

**Stock WireGuard clients stay classical and keep their static 256-bit pre-shared key.** It is random
and not derived from X25519, so a recording is protected as long as that key stays secret. It
reaches the gateway in the netmap, so a recording of the link to the console matters as much as one of the
tunnel. Nodes require HTTPS there since the same release.

**Agility.** The capability has a version. Another combination gets another name and runs beside this
one until every node has it.

## Mixed versions and rollback

- New with new: hybrid. New with old: classical, as before. `required` with old: nothing.
- The two ends learn of a change from their own heartbeats, up to about 20 seconds apart. A live
  session keeps its keys through that gap. In it, a handshake started by the end that already knows is
  hybrid at once; one started by the other end is classical, is refused and is retried. If one end cannot
  reach the console, that lasts until it can. The first version of this decision refused both, which left a
  device that had just joined or been updated without a tunnel for up to one heartbeat.
- After the switch a session keeps its old keys until it is renewed, at most 3 minutes.
- Update the console first, or restart the nodes after it. A node announces what it can do when it registers;
  an older console does not keep `hybrid-kex-v1`, so a node that registered with one stays classical after the
  console's update until it registers again.
- A node put back to an older version registers without the capability and its peers go back to classical.

## Rotation

Every handshake makes new X25519 and ML-KEM keys, about every two minutes while traffic flows. The
pre-shared key stays an independent third input with its own rotation.

That rotation goes by the clock, in epochs of two minutes. The end that started a handshake also takes an answer made
with the key of the epoch before or after its own, because two clocks never change epoch together (patch 6 in
`third_party/tailscale-wireguard-go/PATCHES.md`). This is about epochs only: the hybrid part is unchanged, and the
static pre-shared key of a stock WireGuard client has no neighbours.

## Seeing it

`sovereign_node_tunnel_sessions{key_exchange="hybrid|classical"}` counts live sessions by what the
engine did, and only once both ends have proved that they hold the same keys. On a node that runs on a netmap the log has a line for each peer
when its first session is up or the kind changes, and each applied netmap says with how many nodes hybrid is used.
The console names the nodes that did not announce the capability. What a session really used is visible only in the log and the
metrics of the nodes. The phone and desktop apps have no setting and are always `preferred`.

## Measured

Three nodes with kernel interfaces and the real console, one host, so the figures compare the engines and
predict nothing about a real link.

- On the wire: initiation 1348 bytes and response 1196 between new nodes; 148 and 92 with an old one.
  With IP and UDP headers the initiation is 1376 bytes on IPv4 and 1396 on IPv6. Paths with an MTU of
  1400, 1360 and 1280 worked.
- iperf3, one stream, two rounds: 3923 and 3568 Mbit/s with the previous engine, 4091 and 3969 with this one.
  Two peers at once, sum: 3696 and 3706, against 4545 and 4392.
- First TCP echo on a new session, median: 1.5 ms classical, 2.1 ms hybrid.
- Not measured: memory and battery on an Android phone.

## Known limit: narrow paths that drop fragments

A hybrid initiation is one datagram of 1376 bytes on IPv4. A narrower path has to fragment it, and one that also
drops fragments loses it, where the 176 bytes of a classical one passed. This follows from the sizes and was
not measured. The peers then meet over a relay when they have one, and not at all when they do not:
`preferred` does not fall back to a classical handshake, because an attacker who drops large packets
could then force one. `SOVEREIGN_POST_QUANTUM=off` on the node behind such a path brings the direct tunnel back, without the
protection.

## What stays classical

In the order in which it should change:

1. The link to the console is HTTPS, required for a console on another machine, and hybrid when both ends
   can: nginx prefers X25519MLKEM768 since its image has OpenSSL 3.5, and Go offers it. The image before, 1.27 with
   OpenSSL 3.3, could not, and every connection to the console was classical. `scripts/dev/smoke.sh`
   checks the group. A node set to `required` insists on it. Still classical: a client limited to TLS 1.2 or without ML-KEM, and whatever a reverse proxy in front of
   the console agrees with its clients. The certificate itself is ECDSA.
2. The signature under each platform's own packages. The release manifest and the owner's device list
   ([ADR 0047](0047-signed-device-list.md)) already carry Ed25519 and ML-DSA-87 together.
3. Node identity, the registration proof (X25519 with HMAC-SHA256) and key changes ([ADR 0046](0046-node-key-rotation.md)).
4. The internal CA (ECDSA P-256), peering invitations, app sign-in, canary and audit checkpoints (Ed25519).
5. The relay's own handshake (X25519). It carries WireGuard packets, so it exposes who talks to whom,
   not what they say.

Sign-in through an external provider uses that provider's RSA or ECDSA keys. Symmetric parts (AES-256-GCM,
ChaCha20-Poly1305, HMAC, password hashes) have no public key to break and need no change.

## Consequences

- Claims: "traffic between updated nodes is protected by X25519 and ML-KEM-768 together". Not
  "quantum-proof", and not "post-quantum NeroNet" while identity and signatures are classical.
- A second WireGuard engine lives in the tree and has to be kept up to date. If the original gains a
  post-quantum handshake, take it and delete this one.
