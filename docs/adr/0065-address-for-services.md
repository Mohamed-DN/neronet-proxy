# ADR 0065: An address of its own for every service

- Status: Accepted
- Date: 2026-12-24

## Context

The name of a service ([ADR 0062](0062-names-for-services.md)) leads to the address of its device. Two shared folders
behind one device cannot both be at the port people expect: the second one is opened at a port that somebody has to
type, and the Files app of a phone does not ask for one. A web page over https
([ADR 0064](0064-https-door.md)) needs port 443 for each name.

## Decision

1. **One address for each service of one port**, from `100.127.0.0/16`, the end of the range that is set aside for home
   networks ([ADR 0061](0061-whole-home-networks.md)). The database gives it when the service is made, whatever makes it,
   and it stays when the service is renamed or moved to another port.
2. **It stands for a port of a device, and every policy is asked about that.** The sender, the gateway of a phone and the
   device with the service judge the packet as if it had been sent to the device. There is no second policy to keep in
   step, and access is given, limited and ended exactly as before. At any other port of the address nothing answers.
3. **Only the device with the service changes a packet**, and only its destination. The program sees the real address of
   whoever calls, because some, such as a file server, decide by it.
4. **The port there is the one of the program.** For a thing of the home network it is the port at home: a second NAS is at
   445 of its own address, whatever port the device opened for it.
5. **The address is sent to the peer that holds the device's address**, which the node works out by itself. The control
   plane does not name a peer for it, so with a signed device list
   ([ADR 0047](0047-signed-device-list.md)) it cannot lead anywhere the owner did not sign for.
6. **An address that is given up rests for 30 days**, like a name. Addresses are given in turn, so in practice it takes far
   longer until one comes back.
7. **Both ends have to know it.** Nodes report `service-address-v1`. The resolver answers with the address of the service
   once the asker's node and the device both do, and with the address of the device until then. Where the two ports differ
   an older node is not given the name, because the port people read for it could be another service of the device; the
   name of the device and its port go on working there.

## Consequences

- Nothing changes in the profile of a phone: the range is inside the one it sends to its gateway already.
- The address of the device goes on working at the port the device opened.
- On the device itself the name leads to the device's own address, because nothing for a program there leaves it. Where the
  two ports differ, a person at that very machine uses the port of the device.
- No answer to a ping, and no packet in parts: a part names no port. Programs that send large UDP packets, such as some
  cameras, are opened at the device's address or with the whole home network.
- 65,000 services in one installation. After that a new one answers at its device's address, as all did before.
