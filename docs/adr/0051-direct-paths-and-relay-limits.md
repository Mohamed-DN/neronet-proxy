# ADR 0051: Direct paths behind routers, relay limits and the tunnel engine

Status: accepted. 22 December 2026.

All figures come from `scripts/dev/net-bench.py`, which builds hosts, routers and lines with delay,
loss and a rate in network namespaces on one machine. They compare versions with each other. They are
not measurements of a real network or of a phone.

## Context

Measured before this work: a tunnel that had started on the relay stayed there while it was busy, so a
1 Gbit/s line with 20 ms of delay carried 13 Mbit/s; two nodes behind routers never connected directly;
after a change of network with the peer behind a router nothing passed for as long as was watched (60 s);
a relay had no limit on what one device may use.

## Decisions

1. **A busy tunnel looks for a better path by itself.** At growing intervals (10 s to 80 s) a short burst
   of real packets is copied over the paths preferred to the present one. If the peer is heard there, it
   gets the traffic. The present path always carries everything, so a failed try costs nothing.
2. **The relay tells a node its outside address.** It answers STUN on UDP at the port of its HTTPS
   address (`-stun-addr`, `off` to disable), never with more bytes than it received. The node asks from
   the socket WireGuard uses. No third party's server is involved. Behind a router that uses another port for every
   destination it keeps declaring the first one, so that the fleet does not get a new map every minute.
3. **A new network is noticed, not waited for.** The node looks at its source addresses every 2 s. When
   they change, or it slept, it drops the old relay and control connections and speaks to every peer.
4. **The overlay MTU is 1280.** A full packet then fits a line of 1360 bytes. With 1380, a line of 1420
   lost most of its speed, and all of it where fragments are dropped.
5. **A relay has limits.** 200 Mbit/s per device, over all its connections; 256 connections per address (a /64 of
   IPv6); 8192 connections of admitted devices in all: `-device-mbit`, `-connections-per-address`, `-connections`, or
   `SOVEREIGN_RELAY_DEVICE_MBIT`, `_CONNECTIONS_PER_ADDRESS`, `_CONNECTIONS`; 0 is no limit. A device keeps its four
   newest connections. Those that no admitted device has proved to be its own are counted apart, and beyond half of that
   number a new one replaces the oldest. Connections from the relay's own computer have no limit per address, because a proxy there
   brings everybody; for a proxy on another computer set it to 0. A frame larger than 2 KiB ends the connection.
6. **The tunnel engine stays in Go.** See below.

**The gateway lowers the segment size of a profile device's TCP connections** (`pkg/dataplane/mss.go`), so that a full
packet is at most 1280 bytes on the wire. A stock WireGuard app is out of our reach: on a line of 1300 or 1280 bytes
its uploads all but stopped, with a tunnel MTU of 1280, although the gateway's own packets already got through in
pieces. A smaller `MTU` in the profile does the same, but only for profiles made from now on, and rules out IPv6
inside the tunnel, which needs 1280. Upload / download in Mbit/s, simulated, phone MTU 1280, no rate limit:

| Phone's line | Before this work | Packets may be cut | With the lower segment size |
|---|---|---|---|
| 1340 bytes and more | 547 / 547 | 546 / 547 | 547 / 546 |
| 1300 bytes | 0.5 / 0 | 0.5 / 530 | 547 / 546 |
| 1280 bytes | 0.5 / 234 | 0.5 / 546 | 546 / 548 |
| 1280 bytes, pieces dropped | 0 / 0 | 0 / 539 | 547 / 547 |

UDP is not touched. NeroNet's own nodes keep full packets between themselves.

**Handshakes that cross.** Two nodes read of each other in the same netmap and start a handshake in the same moment.
With the WireGuard library used until now (May 2026) an answer could be mixed with the handshake it crossed: one
direction then stayed silent until a node noticed, up to 50 s in one CI run. Forced to cross in a test program, 365
of 400 pairs ended that way. The library's October version and the engine in use since ADR 0050 don't mix them, and
none of 400 pairs did, but nearly all of them waited five seconds for the next attempt. The engine now makes one end
try again after half a second (patch 5 in `third_party/tailscale-wireguard-go/PATCHES.md`). The desktop apps' plain
WireGuard profiles take the October version.

**The console knows how a pair is connected** (`console/backend/services/PeerPaths.js`). Nodes already said on each
heartbeat which path a peer was last heard on; the server threw it away. It now keeps each node's latest report for
three minutes, in Valkey only: peer, and "direct" or the relay's id. No address, counter, time or history is kept.
`GET /api/stats/topology` gives each link `transport` (`direct`, `relayed`, or null when neither end knows) and
`transport_relay_id`.

A new peer gets its rotating pre-shared key together with the peer. It used to come a moment later, and on a slow phone the
first handshake was over by then and had to be repeated after 5 s. In the Android test on an emulator the first
connection took 7.2 to 8.7 s in three runs before and 1.7 to 2.4 s in five runs after.

The answer to a handshake, like the first message, also goes over addresses learned while it waits for its turn on the next
path. A device list that arrived in that quarter of a second used to withdraw the copies, and an answer sent only to an
address inside the other home network was lost, which cost 5 s. In the simulated network, with both nodes started together
behind home routers or one behind a carrier, 3 of 12 first answers took 5.8 to 6.1 s before and none of 24 took more than
1.7 s after.

A relay that cannot be reached is tried again after half a second and then less and less often, up to every 10 s.

## Result

| | before | after |
|---|---|---|
| 1 Gbit/s, 20 ms, one stream (the line alone: 962) | 13 Mbit/s | 915 Mbit/s |
| Local line, one stream | 1.8 Gbit/s | 3.1 Gbit/s |
| One stream over the relay, 20 ms | 6 Mbit/s | 180 Mbit/s, about 400 without the limit |
| Two home routers | relay | direct |
| A router that changes the port, with a home router or another like it | relay | direct |
| A router that picks a port per destination, with any router | relay | relay |
| Change of network, peer behind a router | over 60 s | 1.4 to 3.3 s |

The local line is no gain of this work: the engine of ADR 0050 came in between, the machine was somewhat faster in the
later run (the line alone: 4.7 and 6.6 Gbit/s), and with the same engine on both sides a second comparison found 2.6 before
and 2.4 after with one stream, 1.5 and 2.1 with eight.

## The tunnel engine

Two hosts, one line, no filter and no NeroNet around the engine; MTU 1280, two rounds, one stream:

| Engine | Gbit/s | CPU seconds per GB, both ends |
|---|---|---|
| wireguard-go, upstream | 4.3 | 5.3 |
| wireguard-go, Tailscale's fork (what the node uses, ADR 0050) | 5.4 to 5.9 | 3.8 to 3.9 |
| GotaTun 0.11.0, Rust | 1.5 to 1.6 | 11.8 to 12.1 |

GotaTun passed an outside review in February 2026 (version 0.2.0) without a serious finding, but replacing
the engine with it would cost speed on Linux and the hybrid handshake, and add a boundary between two
languages. Android, where Linux's offloads are missing, was not measured. The kernel's WireGuard was
not measured either: the test machine has no such module, and packets inside the kernel would pass
neither the node's filter nor the Mux.

The node reaches 3.1 Gbit/s where its engine alone reaches 5.9. A third of its time is encryption and a
fifth system calls. The rest is mostly the copying between the engine and the interface and socket
packages, and the packet filter; that is where more speed is to be found, not in another language.

## Limits

- The rotating pre-shared key changes every two minutes by the clock. A handshake that falls on the change, or between two
  devices whose clocks differ, can still fail and is repeated after 5 s; a session already open is not interrupted.
- While a device sends at its relay limit, its small calls share the connection with the transfer and wait for it. On a
  line where a call takes 43 ms, they took about 120 ms, at worst 130 to 250, where the system allows receive buffers of 1.3 MB
  (`net.core.rmem_max`), and 100 to 250 ms, at worst 400 to 650, elsewhere. Losing packets instead of reading more
  slowly brought the usual call back to 43 ms, but one stream then got 30 to 66 Mbit/s of the 180.
- Battery use was not measured. The node wakes less while idle, which is not the same thing.
