# ADR 0073: Waking a computer at home by opening it

- Status: Accepted; built, tried with simulated machines, not yet with a real computer
- Date: 2026-12-25

## Context

A computer at home that runs all day costs power, and one that sleeps is no use from outside. Most can be woken by a packet
that names their network card (Wake-on-LAN), but only from inside the home: it goes to everybody in the network, and no
router passes it on. A device of NeroNet that stays on is inside already
([ADR 0058](0058-things-of-the-home-network.md)). Others offer a button: somebody wakes the computer, waits, and then opens
it, if they think of it.

## Decision

1. **Opening it is what wakes it.** There is no button. When somebody opens a service of the home network and the thing does
   not answer, the device beside it sends the packet and tries again for up to 90 seconds, with the connection held. Whoever
   may open the service may wake it, and nobody else: there is no second list of people.
2. **Off for each service until an administrator ticks it.** What opens a service by itself, such as a photo backup, wakes the
   computer too, and somebody has to want that.
3. **Only for a visitor.** The device looks every few minutes whether a thing answers; that look wakes nothing. When the
   visitor loses the access or goes away, the waking ends.
4. **Nobody types the address of the card.** The device takes it from the system's table of neighbours whenever the thing
   answers, and keeps it on its own disk. The control plane hears only that it is known. A card that stays on somebody's
   device is one thing less that a stolen server tells about a home.
5. **A node in a container has a helper.** In a network of its own it sees no card of the home, and its packets for everybody
   do not get out. `docker-compose.gateway-wake.yml` adds a second container with the network of the computer. It reads the
   table and sends the packet, for addresses of the named home networks only. It has no port, no capability, no key of the
   mesh and no volume but the one with the socket, which is of the node's user alone. The guide of the server switches it on
   and off with the home network.
6. **A thing that changes keeps its port.** Found on the way: a connection that ends here holds a closed port for a minute, so
   a service that was changed while somebody used it stayed closed for up to five. The port now stays open and lets nobody
   in until the new document is in force, and one that something else holds is tried every ten seconds.

Since [ADR 0084](0084-keys-for-other-programs.md) a program with a key can also have one computer woken, with no visitor there, and since
[ADR 0090](0090-can-it-be-reached.md) an administrator from the map.

## Consequences

- An app may give up before the computer is up. The second try finds it. The portal says so.
- Only Linux tells the node about cards in this way. Elsewhere the console says that it cannot wake.
- The https door ([ADR 0064](0064-https-door.md)) opens its pages itself and wakes nothing yet.
- Whole home networks ([ADR 0061](0061-whole-home-networks.md)) wake nothing: any stray packet would.
- Many computers do not wake over Wi-Fi, and most need Wake-on-LAN allowed in their settings first. The guide says both.

## Tried

`scripts/dev/test-whole-networks.py`: a computer without an address, which answers nobody, gets up when it sees the packet for
its own card. One connection from a phone outside gets its answer after about six seconds. `scripts/dev/scenarios/door.py` has
the helper beside a real gateway in containers. Not tried: a real computer, and Docker Desktop, whose containers never see
the home.
