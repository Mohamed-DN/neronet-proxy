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
| Changes the netmap or strips the capability | not relevant | gets a classical session between nodes with `preferred`; none with `required` |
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

With `required` the netmap cannot weaken the handshake with a node. It still says which entries are
stock WireGuard devices; those are classical and are refused without a pre-shared key. The node does not start with
VLESS + REALITY configured, whose key exchange is classical. An unknown value stops the node: a typo
in `required` must not start a node that accepts less. A node set to `off` announces nothing and asks for nothing, but
still answers a peer that insists on hybrid.

**Stock WireGuard clients stay classical and keep their static 256-bit pre-shared key.** It is random
and not derived from X25519, so a recording is protected as long as that key stays secret. It
reaches the gateway in the netmap: over plain HTTP it can be recorded too, which is a reason
to put TLS in front of the console before anything else.

**Agility.** The capability has a version. Another combination gets another name and runs beside this
one until every node has it.

## Mixed versions and rollback

- New with new: hybrid. New with old: classical, as before. `required` with old: nothing.
- The two ends learn of a change from their own heartbeats, up to about 20 seconds apart. A live
  session keeps its keys through that gap. In it, a handshake started by the end that already knows is
  hybrid at once; one started by the other end is classical, is refused and is retried. If one end cannot
  reach the console, that lasts until it can. The first version of this decision refused both: the Android
  app, whose sign-in announces nothing and whose first connection does, then took 21.8 s to connect
  and stayed on the relay, against 2.4 s before.
- After the switch a session keeps its old keys until it is renewed, at most 3 minutes.
- A node put back to an older version registers without the capability and its peers go back to classical.

## Rotation

Every handshake makes new X25519 and ML-KEM keys, about every two minutes while traffic flows. The
pre-shared key stays an independent third input with its own rotation.

## Seeing it

`sovereign_node_tunnel_sessions{key_exchange="hybrid|classical"}` counts live sessions by what the
engine did, and only once both ends have proved that they hold the same keys. On a node that runs on a netmap the log has a line for each peer
when its first session is up or the kind changes, and each applied netmap says with how many nodes hybrid is used.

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

1. The link to the console is plain HTTP unless the operator puts TLS in front. With TLS, Go and the
   nginx configuration agree on X25519MLKEM768, but both still accept TLS 1.2, which cannot.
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
