# ADR 0061: A whole home network behind a device

- Status: Accepted
- Date: 2026-12-23

## Context

[ADR 0058](0058-things-of-the-home-network.md) opens a home one thing at a time. That is right
for a printer. Somebody with a NAS, two computers, a router and six cameras wants the house as
it is, and somebody with five places wants all five at once.

The usual way, a subnet route, sends `192.168.1.0/24` into the tunnel. Most homes have that same
range, so two of them cannot be reached together, and neither can be from a third place that has
it too. Tailscale answers with IPv6 addresses that carry the number of the site
([4via6](https://tailscale.com/docs/features/subnet-routers/4via6-subnets)), NetBird with a choice
between the routes or with names
([overlapping routes](https://docs.netbird.io/manage/network-routes/resolve-overlapping-routes)).

## Decision

For each device, whoever runs the network chooses: only the device, or the network it is in as well.

1. **Every home gets a range of its own.** The server takes one of the same size out of
   `100.112.0.0/12`, where no device has an address, and the device at home translates one to
   one. `192.168.1.50` is `100.112.1.50` in the first home and `100.113.1.50` in the second: the
   last numbers stay. Nobody installs a route to a home address, so equal ranges do not meet, a
   network cannot loop through two devices, and a device that is at home keeps talking to the
   things there directly.
2. **No new profile.** The range lies in `100.64.0.0/10`, which every WireGuard profile already
   sends into the tunnel. A phone that was set up before the home was opened reaches it as it is.
3. **It is a service** ([ADR 0053](0053-services.md)) of the kind `network`: the same list of
   people and devices, end dates and requests, the same page. It is open to nobody at first.
4. **The machine consents, with a word of its own.** `SOVEREIGN_LAN_NETWORKS` alone still means
   one thing at a time. A network is carried whole only with `SOVEREIGN_LAN_WHOLE=true` beside
   it. The node refuses everything else whatever the server says. `SOVEREIGN_LAN_NETWORKS=auto`
   stands for the network the machine is in.
5. **The machine itself stays closed.** Its addresses are refused at each connection, as are the
   first and last address of the network. A node in a container cannot know the addresses of the
   computer around it: `SOVEREIGN_LAN_WHOLE_EXCEPT` names them, and the guide of
   `neronet-server` fills it in and says when the computer got another address.
6. **Decided twice.** Where the traffic enters, which is the gateway for a phone with a store app
   and the device itself otherwise, and again at the device at home. Both hold the list and the
   stored rules that concern it. No rule of the policy is made or changed for a home. A stored
   DROP that names the home, a part of it or the device that carries it still holds; one that
   closes everything takes the device off the list. A change ends the open connections it no
   longer allows.
7. **Nothing at home can open a connection.** The device dials from its own system in user
   space, as an exit does: no capability, no translation table, and it runs in a rootless
   container.
8. **Several devices in one home do not get in each other's way.** One carries the network. The
   others stand by, with the same addresses, and one takes over after about 50 seconds without a
   sign of life. It stays there when the first comes back, because each move ends the open
   connections. When a second device offers a range that is already open, the page asks whether it
   is in the same place, and suggests the answer from whether the Internet sees both at one address.
9. **Names.** A thing can have one: `nas.<home>.<search domain>`. Only somebody who may use it
   gets an answer, and only the full name exists: two homes can both have a `nas`, and a home
   called `com` must not answer for a site of the Internet.

## Consequences

- Everything in that network can be reached by the people on the list, also what has no
  password. The page says so before it is opened, and points to ADR 0058 for one thing.
- Things at home see the device at home as the sender, not the person.
- TCP and UDP only. Ping does not work, and lists that fill by themselves (AirPrint, Bonjour,
  casting) stay empty.
- A web page that sends the browser to its own home address does not work from outside.
- A second device in one home is asked for its own consent and knows only its own addresses.
  If it takes over, the computer of the first one is a thing of the network like any other, unless
  it is named in the exceptions there.
- IPv4 only, private networks from `/16` to `/32`, and one range for each of at most 16 networks
  of `/16`, or many more smaller ones. IPv6 at home is not carried.
- At most 4,096 connections for a device that carries, 512 from one client; two hours of silence end one.
- Both ends need a version that knows this: the gateway of a phone, or the device itself. The
  console names those that have to be updated. Update the server before a node that turns this on.
- Reaching a home from outside at its own addresses is not offered. It would need a new profile
  and could serve one home of each range.
- Tried with real nodes and a real WireGuard tunnel among simulated homes behind address
  translation (`scripts/dev/test-whole-networks.py`), not with an iPhone or a real router.
