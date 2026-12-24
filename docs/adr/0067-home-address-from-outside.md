# ADR 0067: One name at home and away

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
5. **Only devices with a store app**, phones and computers alike. A device with a NeroNet node opens a service by its name
   in the mesh. A node takes such a packet only from a device it is the gateway of.
6. **Any name of the person's own that leads there works away too, and nothing changes on the device.** Every profile sends
   its names to the resolver of the gateway ([ADR 0034](0034-mesh-names-for-profiles.md)). Where the answer from outside
   is exactly a home address of a service that this device may open, the resolver gives an address of the service in the
   mesh instead, which every profile has already. There is no list of names: any number of them, for any kind of service,
   also one that is added later. A name never leads to another machine than at home, only by another way. A device without
   the access gets the answer as it was, and so does everybody for every other name.
7. **One name is the whole machine.** The DNS knows no ports, so the address that is given stands for all services of that
   machine at home that are turned on, each at its own port and by its own list. The answer is good for 30 seconds, because
   it is another one at home. Where the name has an address of IPv6 or a record for browsers (HTTPS) too, the device is told of
   none, or it could go past the mesh.
8. **The owner's signed list** ([ADR 0047](0047-signed-device-list.md)) **names home addresses with their device.** A
   gateway that checks the list lets a service answer at a home address, and names lead there, only where the list has that
   address for the device of the service and the port of the device that leads there, or the network around it as one that
   this device carries. Otherwise the service keeps its other addresses. The device in turn opens nothing else behind a port
   that is signed for one thing. So a list needs a new signature after a service is turned on, or gets another address or
   device, and the page of the services says when the list there does not have it as it is. A device from before this would
   refuse such a list whole: until every one that checks the list reports `signed-home-addresses-v2`, the export leaves the
   addresses out and names the devices to update.

The control plane sends the address (`home` in the document) only to nodes that report `service-home-address-v1`. The
console names the gateways that do not. The device beside the thing needs nothing new.

## Consequences

- The gateway keeps which TCP connections of phones came by the home address, for as long as it does for the services' own
  addresses. A phone that used one port of its own for two addresses of the same service at the same moment would confuse
  the two; the systems choose another port for each connection.
- With the VPN on, a phone cannot reach a stranger's machine that has the same address in the network it visits. Only that
  one address is concerned.
- Whoever wants to use the numbers themselves adds the address to the profile once (`192.168.1.178/32` in the allowed IPs).
  The app makes a route of it, which is narrower than that of a foreign network with the same range.
- That is also the way for a device that does not ask the gateway: Windows may take the answer of the Wi-Fi it is in, and a
  browser can have a resolver of its own.
- An app that switches the VPN off at home knows the home only by the name of its Wi-Fi.
- A device whose exit is another node of the mesh asks that node's resolver, and gets the answer as it is.
- For each question for an address of IPv6, or a record for browsers, with an answer, the gateway asks for the one of IPv4 as well, while a service has
  a home address.
- `scripts/dev/test-whole-networks.py` tries it with a stock WireGuard client: away, in a foreign network with the same
  addresses, at home with and without the tunnel, and by a public name with a profile that knows nothing of it. How iOS itself chooses between the two routes, and
  its automatic connection, need a real iPhone.

## Alternatives

- **An exit with access to the home network** ([ADR 0032](0032-exit-nodes-for-profile-devices.md)) opens
  far more than one service, and takes all other traffic too.
- **A whole home network under its real addresses** cannot work for two homes with the same range, which is why
  [ADR 0061](0061-whole-home-networks.md) gives each its own.
- **The home addresses in each new profile** need a new scan for every service that comes later.
- **A list of names in the console** is one more thing to keep, and could lead a name somewhere else than its owner says.
