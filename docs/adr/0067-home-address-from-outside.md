# ADR 0067: One address at home and away

- Status: Accepted
- Date: 2026-12-24

## Context

A file server at home is `192.168.1.178` there, and another address through NeroNet: that of the device beside it
([ADR 0058](0058-things-of-the-home-network.md)) or the service's own ([ADR 0065](0065-address-for-services.md)). In the
Files app of a phone these are two entries, and the person has to pick the right one and to switch the VPN by hand. What
they want is one entry that works at home with the VPN off and away with it on.

## Decision

1. **A thing of the home network may also answer at its home address and port**, for phones with a store app. The gateway of
   the phone gives such a packet the address and port of the device that leads to the thing, before any rule is asked, and
   gives the answer the home address back.
2. **It opens nothing by itself.** Every policy is asked about the device and its port, as for the service's own address, so
   the list of the service decides, and an access that ends does so here too. No network is routed: any other port, and any
   other address of that home, is what it was before.
3. **Off until an administrator turns it on**, for each service. It needs the same right as any change of a service, and is
   written in the audit log.
4. **One service for an address and port in an organisation.** Two homes can have the same addresses, but a phone has only
   one way to them; the second is refused with the reason. Whoever wants both opens them at the services' own addresses.
5. **Only phones.** A device with a NeroNet node has names and does not get routes for home addresses. A node takes such a
   packet only from a device it is the gateway of.
6. **The person adds the address once to the profile in the app** (`192.168.1.178/32` in the allowed IPs). The app makes a
   route of it, which is narrower than that of a foreign network with the same range. The VPN can stay on at home,
   which is the safer choice. An app that switches it off there knows the home only by the name of its Wi-Fi.
7. **A public name may lead there.** The resolver of the gateway passes on the answer for a name outside the mesh as it is,
   also when it is a private address.
8. **The owner's signed list** ([ADR 0047](0047-signed-device-list.md)) **does not vouch for home addresses yet.** One in a
   network that the list names for a device is taken only for a service of that device. Any other is the word of the
   control plane, within what the rules let the phone open. Signing the address with its device is the next step.

The control plane sends the address (`home` in the document) only to nodes that report `service-home-address-v1`. The
console names the gateways that do not. The device beside the thing needs nothing new.

## Consequences

- The gateway keeps which TCP connections of phones came by the home address, for as long as it does for the services' own
  addresses. A phone that used one port of its own for two addresses of the same service at the same moment would confuse
  the two; the systems choose another port for each connection.
- With the VPN on, a phone cannot reach a stranger's machine that has the same address in the network it visits. Only that
  one address is concerned.
- The console does not put the address into new profiles: at that time nobody knows which services the phone will get.
- `scripts/dev/test-whole-networks.py` tries it with a stock WireGuard client: away, in a foreign network with the same
  addresses, at home with and without the tunnel, and by a public name. How iOS itself chooses between the two routes, and
  its automatic connection, need a real iPhone.

## Alternatives

- **An exit with access to the home network** ([ADR 0032](0032-exit-nodes-for-profile-devices.md)) opens far more than one service, and takes all
  other traffic too.
- **A whole home network under its real addresses** cannot work for two homes with the same range, which is why
  [ADR 0061](0061-whole-home-networks.md) gives each its own.
- **A name with two answers**, one at home and one away, depends on what the phone still remembers when it changes networks.
