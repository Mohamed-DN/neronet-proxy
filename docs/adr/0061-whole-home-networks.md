# ADR 0061: A whole home network behind a device

- Status: Accepted
- Date: 2026-12-23

## Context

[ADR 0058](0058-things-of-the-home-network.md) opens a home one thing at a time. That is right
for a printer. Somebody with a NAS, two computers, a router and six cameras wants the house as
it is, and somebody with five places wants all five at once.

The usual way, a subnet route, sends `192.168.7.0/24` into the tunnel. Most homes have that same
range, so two of them cannot be reached together, and neither can be from a third place that has
it too. Tailscale answers with IPv6 addresses that carry the number of the site
([4via6](https://tailscale.com/docs/features/subnet-routers/4via6-subnets)), NetBird with a choice
between the routes or with names
([overlapping routes](https://docs.netbird.io/manage/network-routes/resolve-overlapping-routes)).

## Decision

For each device, whoever runs the network chooses: only the device, or the network it is in as well.

1. **Every home gets a range of its own.** The server takes one of the same size out of
   `100.112.0.0/12`, where no device has an address, and the device at home translates one to
   one. `192.168.7.60` is `100.112.7.60` in the first home and `100.113.7.60` in the second: the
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
   stands for the network the machine is in. The gateway of the server runs in a container, where
   that would be the network of the server's own containers, so it takes only a network by name.
5. **The machine itself stays closed.** Its addresses are refused at each connection, as are the
   first and last address of every network it offers, opens or is in. A node in a container cannot know the addresses of the
   computer around it: `SOVEREIGN_LAN_WHOLE_EXCEPT` names them, and the guide of
   `neronet-server` fills it in and says when the computer got another address.
6. **Decided twice.** Where the traffic enters, which is the gateway for a phone with a store app
   and the device itself otherwise, and again at the device at home. Both hold the list and the
   stored rules that concern it. No rule of the policy is made or changed for a home. A stored
   DROP that names the home, a part of it or the device that carries it still holds; one that
   closes everything takes the device off the list. The first rule that fits decides, with one
   exception: an ACCEPT that only names the device that carries the home, or the addresses of the
   mesh, does not cancel a later DROP that names the home, and one that names more than the home
   does not cancel a later DROP for the home or a thing in it. What somebody closed at home stays
   closed. A DROP for one port of the device that carries a home is about that device and says
   nothing about the home. The simulator and the policy tests judge an address of a home the same
   way. A change, or a revoked key, ends the open connections it no longer allows.
7. **Nothing at home can open a connection.** The device dials from its own system in user
   space, as an exit does: no capability, no translation table, and it runs in a rootless
   container.
8. **Several devices in one home do not get in each other's way.** One carries the network. The
   others stand by, with the same addresses, and one takes over after about 50 seconds without a
   sign of life. It stays there when the first comes back, because each move ends the open
   connections. **Only a device in the same place takes over**: the relays must see both at one
   public address, by what each reported last. A laptop that was taken to another house can find
   the same range there, and it is somebody else's network. Without that, nobody takes over, the
   card says so, and the alert for the silent device rings. A device that is removed hands its home
   to one that is not known to be elsewhere; when all are, the home goes with it. Choose devices
   that never leave the place: one that carries a home alone is not checked. When a second device offers a range that is already open, the page asks whether it
   is in the same place, and suggests the answer from whether the Internet sees both at one address.
9. **Names.** A thing can have one: `nas.<home>.<search domain>`. Only somebody who may use it
   gets an answer, and only the full name exists: two homes can both have a `nas`, and a home
   called `com` must not answer for a site of the Internet.
10. **The owner signs it too.** With a signed list of devices
   ([ADR 0047](0047-signed-device-list.md)) the range of a home is a route of each device that can
   carry it, so a newly opened home needs a new signature. The list may name ranges of the pool up
   to `/16` where no device has an address, and nothing else of the mesh. A node from before this
   would refuse such a list whole: until every node that checks the list knows homes, the export
   leaves them out and names the devices to update.
11. **Large UDP packets pass.** A camera sends more than the tunnel takes at once, and only the
   first piece names the ports. The pieces of a UDP packet whose first piece was let through
   follow it for five seconds; any other piece is dropped.

## Consequences

- Everything in that network can be reached by the people on the list, also what has no
  password. The page says so before it is opened, and points to ADR 0058 for one thing.
- Things at home see the device at home as the sender, not the person.
- TCP, UDP and ping ([ADR 0109](0109-ping-in-a-home.md)) only. Lists that fill by themselves (AirPrint, Bonjour,
  casting) stay empty.
- A web page that sends the browser to its own home address does not work from outside.
- A second device in one home is asked for its own consent and knows only its own addresses.
  If it takes over, the computer of the first one is a thing of the network like any other, unless
  it is named in the exceptions there.
- IPv4 only, private networks from `/16` to `/32`, and one range for each of at most 16 networks
  of `/16`, or many more smaller ones. IPv6 at home is not carried.
- At most 4,096 connections for a device that carries, 512 from one client; two hours of silence
  end one. Of these at most 1,024 pairs of UDP ports, 256 from one client; one minute ends them.
- The server judges a client only when a node asks about it. With 1,000 devices, 20 homes and 500
  rules this adds some 50 ms to the document of a node, which takes 1.2 s without any home.
- Two houses behind one address of a provider look like one place. A stand-by moved between such
  two would take over.
- Both ends need a version that knows this: the gateway of a phone, or the device itself. The
  console names those that have to be updated. Update the server before a node that turns this on.
- Reaching a home from outside at its own addresses is not offered. It would need a new profile
  and could serve one home of each range.
- Tried with real nodes and a real WireGuard tunnel among simulated homes behind address
  translation (`scripts/dev/test-whole-networks.py`), not with an iPhone or a real router.
