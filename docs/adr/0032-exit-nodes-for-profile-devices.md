# ADR 0032: Exit nodes for profile devices, phase 1

**Status:** Accepted (phase 1)
**Date:** 2026-11-12
**Deciders:** owner (Mohamed), lead engineer

## Context

A phone that joins through the profile gateway (ADR 0029) with the stock WireGuard app reaches
the overlay only (`AllowedIPs = 100.64.0.0/10`). The owner wants what Tailscale calls an exit
node: the phone sends all its internet traffic through a place the user or an administrator
chose, the owner's home connection (the gateway) or a mesh node marked as an exit.

Constraints: the gateway runs the userspace netstack with no capabilities
(`docker-compose.gateway.yml`), so kernel forwarding and NAT are not available; the phone runs
a client that enforces nothing; and an exit that is down must never turn into a direct path.

## Decision

### Control plane

- `nodes.exit_node_id` on a profile device names its exit; `nodes.exit_allow_lan` (admin only)
  lets it reach the exit's private networks. An exit is a mesh node of the same organisation
  registered as `EXIT_BRIDGE` or `HYBRID`, which a node is only when its operator started it
  with `-enable-exit`. The gateway is an exit on the same terms.
- Who may choose: administrators always; the device's owner when
  `organizations.exit_self_service` is on. `ExitService.mayChooseExit` is the one hook ADR
  0030's `devices.exit.set` replaces.
- API: `GET /api/devices/exits`, `PUT /api/devices/exit-policy`, `PUT /api/devices/:id/exit`,
  and `exit_node_id` on `POST /api/devices/profile`, which then answers
  `allowed_ips: ["0.0.0.0/0", "::/0"]` and `dns: ["100.100.100.100"]`.
- Netmap: the gateway's device entry carries `exit` (`via: self` or `via: mesh` + node id) and
  the device's internet rules (enabled ACL rules whose source covers the device and whose
  destination reaches outside the overlay, in priority order). The gateway holds the one mesh
  exit with `0.0.0.0/0, ::/0`; that exit gets `exit_clients` and routes the devices back to
  the gateway. `100.100.100.100` is never allocated to a node.

### Data plane (`pkg/dataplane/egress.go`, `egress_stack.go`)

In the tun wrapper, before forwarding: a decrypted packet from an exit client to a non-overlay
address (or to `100.100.100.100:53`) is checked and then

- **local** (this node is the exit): injected into a second gVisor stack of our own,
  promiscuous and spoofing, whose TCP and UDP forwarders dial the destination from the host
  (Tailscale's userspace exit design). Replies are queued back to wireguard-go. DNS to
  `100.100.100.100:53` goes to the exit host's resolver (`SOVEREIGN_EXIT_DNS` or
  `/etc/resolv.conf`).
- **mesh**: relayed inside WireGuard to the default-route holder; a small conntrack lets only
  replies to the client's own flows back.
- **none**: dropped and counted. No fallback, ever.

Checks, in order: fragments and anything but TCP/UDP dropped; RFC 1918, CGNAT/overlay and ULA
dropped unless `allow_lan`; loopback, link-local (169.254.169.254 included) and multicast
always dropped; then the internet rules, first match, no match accepts (the assignment is the
grant). The mesh exit repeats every check. A node without `-enable-exit` never dials.

## Consequences and limits (phase 1)

- One mesh exit per gateway: WireGuard routes by destination, so a device that chose a second
  mesh exit has no usable exit and its internet traffic is dropped.
- No ICMP through an exit (ping fails); no IPv6 egress beyond what the exit host has.
- Abuse and legal: traffic leaves with the exit operator's address, and the operator can see
  destinations. Consent is the `-enable-exit` flag; every exit assignment is audited. Phase 2:
  per-exit allow lists, rate limits, abuse-port blocking (`pkg/bridge/sandbox.go` already has a
  list), and an exit picker in our Android app; a phone as an exit needs the v1 mesh client.

## Addendum (30 November 2026): the app's direct exit

**Status:** Accepted for the Linux app, proven end to end in containers. Part B of ADR 0040.

The Linux app (`neronet-appd`, run as root with a kernel interface) can send the whole computer through
a mesh exit, with no gateway in the path: the app is a direct client of its exit. ADR 0032's checks,
counters and no-fallback rule are unchanged; what follows is what is new.

### What is selected where

- **The person chooses, on the device.** `neronet-appctl exits` lists what the console offers,
  `neronet-appctl exit NAME` chooses (a node id, or the name its operator gave it) and `exit ""` clears,
  `neronet-appctl lan allow|deny` says whether this device may reach its own local network meanwhile.
  The app asks the console with scope `exit:select`: `GET /api/app-auth/app/exits` and
  `PUT /api/app-auth/app/exit`. The permission is ADR 0032's: an administrator, or the owner when the
  organisation allows self-service (`PUT /api/devices/exit-policy`). Choosing is audited (`APP_EXIT_SET`).
  The choice is stored on the console (`nodes.exit_node_id`, and `nodes.client_allow_lan`, migration 062)
  and kept on the device, so a tunnel that loses sight of the console does not forget it.
- **The console decides whether it counts.** A choice produces anything only while the exit is a usable
  mesh exit of the organisation (`EXIT_BRIDGE` or `HYBRID`, not quarantined), the device is not
  quarantined, its app session is not revoked and the person still has the right. Otherwise the netmap
  stops giving it.
- **The netmap carries it.** The app gets its exit as a peer holding `0.0.0.0/0` and `::/0`, and
  `use_exit: <node id>`; the exit gets the app as a peer and as an `exit_clients` entry (with the
  device's internet rules). No other peer holds the default route.
- **The exit's own LAN** stays an administrator's decision (`exit_allow_lan`). The app's `allow_lan`
  concerns only the app's own local network.

### Routing

Policy routing in the style of `wg-quick`, with our packet mark, in a table and at priorities of our own
(`pkg/clientcore/exitroute.go`), for IPv4 and IPv6:

```
pref 17000  table main suppress_prefixlength 0   the main table without its default route
pref 17001  not fwmark 0x4e45  table 17999       everything else, to the tunnel
table 17999 default dev nero0
```

The service's own sockets carry the mark (`pkg/sockmark`), so the transport to the exit, the control
plane and the relays reach their real destinations; everything else goes into `nero0`. Nothing edits the
main table. Removal deletes exactly those two rules and that table: at disconnect, when the exit is
cleared, and at the next start of a service that was killed.

The app's own packet filter lets TCP and UDP to public addresses (and the exit's resolver on port 53)
out while an exit is in force, and takes back only replies to flows it sent
(`acl.NetstackFilter.ExitRoute`, `dataplane.ACLFilter`; on while the document says `use_exit` and a kept
peer holds the default route). Private ranges, the overlay, link-local, multicast and every other
protocol stay under the compiled policy. The exit repeats the ADR 0032 checks and applies the
organisation's internet rules, so the policy is not written twice.

Switching exit while connected removes nothing: until the new exit is in the netmap, packets for the old
one have no peer and are dropped.

### DNS

With an exit, the system is pointed at `100.100.100.100` through the tunnel (systemd-resolved: a `~.`
routing domain on the link; resolvconf: first nameserver, the network's own stay listed after it), and
the exit answers: mesh names from its netmap, everything else from its resolver (`SOVEREIGN_EXIT_DNS` or
`/etc/resolv.conf`). An exit serves that resolver for its exit clients even when it serves no profile
device. The app's own local resolver is stopped, and the address it gave the interface is taken off it
(left there it is a local address, and the exit's resolver is never asked). Clearing the exit puts the
mesh resolver back as it was.

### Kill switch

Mode `auto` (the default) arms the ruleset of ADR 0040 when the exit is chosen and disarms it when the
exit is cleared; `on`, `lockdown` and `off` behave as before. The exceptions are the loopback, `nero0`,
the service's mark, DHCP, and the private ranges only after `lan allow`. `exit_status` in the state is
`active` when the chosen exit is in the netmap in force and `waiting` when it is not; the routes and the
kill switch stay either way, so an app whose exit is gone has no internet instead of an open one.

### What is measured

`scripts/dev/test-app-e2e.sh --exit` runs the whole `--tun` scenario first, then this one: the real
binaries, the real console and database, two real mesh nodes started as exits, a fake internet
(198.51.100.0/24) only the exits are attached to, and the Linux app as root with a TUN device in its own
container. Probes run as an ordinary user. A table `inet leakwatch` in the app's container counts, on
the uplink `eth0` and for every packet that is not the service's own (mark `0x4e45`): packets to the
internet, to the network's own resolver, over IPv6, and to the LAN host.

- The internet server sees the chosen exit's address, for both exits, and not the app's.
- The main table (a decoy route included) is unchanged during the exit and identical after clearing it;
  the policy rules, table 17999, `resolv.conf` and the nft table are as before after clearing.
- LAN denied: a LAN host on the app's network is refused and no packet for it reaches the uplink. After
  `lan allow` it answers and its packets are counted on the uplink; `lan deny` refuses it again, on a
  connected tunnel, with no reconnect.
- A probe loop sends to the internet, the LAN host, a name and an IPv6 address about five times a second
  (620 attempts, 155 rounds) through two switches of exit and the stop of the active exit's container:
  the counters for the internet, for DNS to the network's resolver and for IPv6 do not move, not one
  probe reaches the internet between the exit's stop and the move to the other exit, and the kill switch
  stays armed throughout.
- Red first: with no exit the same probe makes the internet counter move, so the zeros above are a
  measurement and not a blind instrument. Three defects were found by this scenario, and are fixed with
  it: the app refused to choose an exit by the name or id the console gives it; its own packet filter
  dropped every internet packet before the exit saw it; and the resolver address it had given the
  interface stayed there when an exit was chosen.
- DNS through the exit: a name only the exit's resolver knows resolves, and the network's resolver does
  not see it; after clearing the exit, the network's resolver answers it.
- IPv6: the default route is installed into the tunnel as well (the container had IPv6); an IPv6
  connection to a documentation address does not complete, and no IPv6 packet leaves the uplink. The fake
  internet has no IPv6, so IPv6 through an exit is not shown to carry anything.

### Not covered

- macOS, Windows and Android: this is the Linux service only. A machine whose kernel has IPv6 disabled
  was not run, so whether the IPv6 default route is refused there, and how the tunnel reacts, is unknown.
- `exit_status` says whether the exit is in the netmap, not whether it answers. The console keeps a
  stopped node as a peer until it is removed or quarantined, so with the exit container stopped the state
  stayed `active` (observed over 45 s). The app is closed, not told. A liveness report (WireGuard
  handshake age) is a later step.
- `allow_lan false` is enforced by the kill switch. With the kill switch mode `off` the local network
  would still be reached through the connected route of the main table; that combination was not measured.
- Under resolvconf the network's own resolver stays listed behind the exit's. It was never asked in the
  measurements, but a glibc resolver that gets no answer from the first server tries the next: with the
  LAN allowed such a query would leave on the LAN. Not measured.
- `kill -9` of the service with an exit chosen (the kill switch alone is covered by the `--tun`
  scenario), many apps on one exit, throughput and MTU, ICMP (no ping through an exit, as before), a real
  network (a home line, a real resolver, a captive portal), and the abuse and legal limits of an exit,
  which ADR 0032 leaves to phase 2.
