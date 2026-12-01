# ADR 0044: A node that cannot declare an endpoint still gets a direct path

Status: accepted. 1 December 2026.

## Context

A mesh node takes a peer's UDP packets only from an address the netmap declares for that peer
(`pkg/transport/mux.go`: "only a declared path may carry a peer's packets"). The reason is the usual
one for an open UDP port: a source address is not an identity, so anything from an address nobody
declared is dropped before WireGuard sees it, and nothing is sent to an address nobody declared.

That rule locks out a node that has nothing to declare. The Android app is the case in point: the
system refuses it the interface list (`netlinkrib: permission denied`), it does no STUN, so the console
never learns an address for it (ADR 0040, Android addendum). Behind the phone's NAT every UDP flow also
has a new source port, so even a known address would not be the right one. Result, measured in the
emulator: every connect gave UDP its 8 s wait, the peer dropped the phone's packets ("from addresses no
peer declares"), and the node moved to the relay. The relay works; the 8 s are pure loss, and a
direct path is never used although the phone can send UDP to a public peer and the peer's answers
come back through the same NAT mapping.

Two parts of the code are involved. The multiplexer (`Mux`) decides which packets reach WireGuard and
where WireGuard's packets may go. The app core (`clientcore`) pins the node to UDP first, waits 8 s for
a handshake and only then pins it to the relay.

## What was compared

| | (a) learn from an authenticated WireGuard packet | (b) reflexive address through the relay or control plane | (c) skip the UDP wait when nothing can be declared |
|---|---|---|---|
| Result | a direct path with no console round trip, and it follows a NAT rebinding | a declared endpoint, so peers dial it | no 8 s on the relay, but no direct path by itself |
| Time to a direct path | one round trip of the handshake | one heartbeat plus one netmap fetch at the peers: the 10 to 25 s the Windows addendum measured, and the port is only right through a NAT that keeps ports | none gained |
| New server pieces | none | a UDP echo on the relay or the console, a new field in the heartbeat, console validation | none |
| What an attacker gains from forging a source address | nothing: an unauthenticated packet is never a path | the node's report is trusted: an enrolled node can declare any address (a victim's) as its own and make peers send handshakes there; today's rule already allows that, (b) adds a reason to rely on it | nothing |
| Steering | only by replaying a packet WireGuard authenticates, from an on-path position, as in stock WireGuard roaming | the console's record is the control point | none |
| Amplification | a handshake answer (92 bytes) to an initiation (148 bytes) and a peer's own traffic, as stock WireGuard | none new | none |
| Works behind symmetric NAT | yes (the packet shows the real mapping) | no (the mapped port belongs to a probe socket, not WireGuard's) | not relevant |

**(a)** is the only one that finds the address the peer will actually see, because it reads it off a
packet that arrived. It is also the one that touches the rule above, so it is the one that needs a design.
**(b)** needs infrastructure, is slower, is wrong behind a NAT that changes ports per destination, and
widens what the console is trusted to say; it stays a later option for a node that is never the first to
speak. **(c)** alone removes the loss but leaves every phone on the relay for good.

## Decision

Both (c) and (a), with (b) not built.

### The Mux learns a UDP address for a peer, under five conditions

1. **Only a packet WireGuard authenticated.** Two events count, both produced by wireguard-go and neither
   by the Mux's reading of a header:
   - WireGuard answers a handshake initiation with a response. The response is written only after the
     initiation's static key and timestamp verified, and its MAC1 names the initiator's key, so the Mux
     can tell which peer it is for (this is how profile devices of ADR 0029 are answered). The address is
     learned at once but *tentatively*: it lives 15 s and is only kept if the second event follows.
   - The WireGuard state sampler (`Device.SampleAuthenticatedPaths`) sees a new handshake or a higher
     receive counter for a peer whose endpoint, as wireguard-go holds it, is an address the Mux has not
     declared. wireguard-go sets that endpoint only after the AEAD and the replay window accepted a packet
     (roaming), the same fact `ConfirmAuthenticated` already relies on for declared paths. The learned
     address is then *confirmed* for 2 minutes and every later authenticated packet from it renews that.

   Nothing else ever creates a path: not a packet's type or length, not a receiver index, not a cookie.
2. **Only for a peer whose key is in the netmap** (the Mux holds only those), **never for a profile device**
   (those keep their own binding), **and only while no declared UDP path works for that peer**: the peer
   has none, or none has carried an authenticated packet for 30 s.
3. **Bounded.** One learned address per peer, one peer per address. A newer authenticated address replaces
   the older one of the same peer. Nothing is kept per source: a packet from an unknown address that is
   not a handshake initiation or a data packet is dropped as before, and those two are let through to
   WireGuard only within a global budget (200 packets a second, burst 400). A flood of forged sources
   exhausts the budget, creates no state, and the packets beyond it are dropped as today.
4. **A declared path that works always wins.** While a declared UDP path of the peer has carried an authenticated
   packet in the last 30 s, the learned address is not a candidate and is not renewed. While none has, the learned
   address is tried first among the UDP paths, because an authenticated packet came from it and none has come from the
   declared ones; the declared ones stay in the list. (The first version put it last: a peer that used to declare an
   address answered a phone's handshake first at the dead declared address and only 250 ms later at the learned one, and
   when the relay copy was not there yet the phone waited 5 s for the retransmission.) A learned address never replaces a
   declared one, never appears in the declared list (`PeerPaths`), and is not "learned" when it is a declared address.
5. **Logged, and it expires.** Learning, replacing and expiring each write one line naming the peer by
   the first eight characters of its key and the address, only when the address changes (a renewal is
   silent). Expiry is checked on every use, so an address that stops being renewed is gone after 15 s
   (tentative) or 2 minutes (confirmed), without a timer to leak.

What stays dropped: data, cookie and response packets from an unknown address that WireGuard does not
authenticate (they never become a path), every packet to an address no peer owns, every send of
anything but a handshake response to an unattributed address.

### The app skips the wait it cannot win

When the node's own discovery returns no address and no STUN server is set, the node knows that
nobody can dial it, so UDP can only work if it speaks first and is learned. The UDP attempt then:

- starts with every allowed path (the Mux already races a handshake initiation over a peer's paths, UDP at
  once, the relay 250 ms later, and WireGuard roams to whichever answers), instead of UDP alone;
- is proved by the first handshake, and the method is read from the path that carried it: `udp` when a
  direct path answered, `relay` otherwise, with the reason `no_handshake` (UDP was tried and no peer
  answered on it, which is true);
- is not used when the person or the organisation forced UDP (a forced order means exactly that path).

A node that can declare an address behaves exactly as before.

## Security analysis against the reason for the rule

- **Spoofed sources.** An off-path attacker cannot make a path: it has to produce a packet WireGuard
  accepts, which needs the peer's private key or a captured packet. Its forged initiations fail MAC1 or
  AEAD, produce no response, and so no binding. Its forged data packets fail the AEAD. The only cost it
  can impose is the CPU of those checks, bounded by the budget in condition 3.
- **Amplification and reflection.** Nothing is sent to an unattributed address except the one handshake
  response that binds it, 92 bytes for a 148-byte initiation, which stock WireGuard also sends. After the
  binding the address carries that peer's own traffic, no more than a roaming peer would get.
- **Steering a peer's traffic.** An attacker who is on the path and replays a captured initiation or data
  packet from its own address before the original arrives can move the learned address to itself, as
  stock WireGuard's roaming lets it. It learns nothing (everything is encrypted to the peer), the real
  peer's next authenticated packet moves the address back, and the tentative binding of an
  initiation expires in 15 s. It cannot touch a declared path and it cannot do this to a peer that has a
  working declared UDP path. An attacker on the path can already drop the packets, so this adds no
  capability.
- **A malicious enrolled peer.** It can only make the Mux send to the address its own authenticated
  packets came from, which is what any WireGuard peer can do.
- **Netmap authority.** The set of peers still comes from the netmap. A revoked peer is removed with its
  learned address (`RemovePeer`), and a peer's learned address is never used for another peer.

(b) was rejected partly on this ground: it moves the trust to the console's record of an address that
the node itself reported.

## Consequences

- A phone (or any node with nothing to declare) connects in about one round trip and uses the direct path
  when the peer is publicly reachable; otherwise it is on the relay after about the relay's own
  handshake, not after 8 s.
- A new `-no-endpoints` option of `neronet-appd` (and `meshnode.Options.NoEndpoints`) makes a node
  declare no address, for the lab and for a device that does not want peers to dial it.
- A peer that is itself behind a NAT is still reached through the relay: only the side that speaks first
  can be learned, and a path needs the other side to be publicly reachable. This is the same limit as
  without learning; the relay stays the way in.
- The control plane, the console and the contract are not changed. The console shows the result through
  `client_transport` as before.

## Proof

Filled in at the end of the work, with the run ids and the numbers (see the section below).
