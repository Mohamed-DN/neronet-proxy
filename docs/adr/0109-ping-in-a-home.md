# ADR 0109: Ping in a home

Status: accepted, 1 January 2027

## Context

A home network opened through a device ([ADR 0058](0058-things-of-the-home-network.md), [ADR 0061](0061-whole-home-networks.md)) carried
TCP and UDP. A ping got no answer, so the first thing anybody tries said that nothing is there. Whoever comes from a VPN with subnet
routes is used to an answer.

## Decision

- **The thing itself is asked.** The device that leads to the home sends one ping of its own and answers only once the thing did, with
  the same bytes. Nothing is answered in its place, so an answer means what it means at home and takes as long.
- **Only whoever may open it.** In a whole home a ping follows the list of people and the rules. A rule about a port says nothing of
  it, one that closes everything closes it too. For a single service it is enough to be allowed to open one service on the same machine;
  that holds for the service's address, its name and the address it has at home ([ADR 0067](0067-home-address-from-outside.md)).
- **Silence says nothing.** A thing that is off, one that answers no ping and one that is not for the sender are all silent.
- **Asked again before the answer goes back**, so an access that ended meanwhile brings none.
- **Without a right for the node.** Linux and macOS let an ordinary program send a ping and hear the answer to it. In the container of
  the gateway this is switched on for its user alone, in `docker-compose.gateway.yml`. On Windows the service has the right already.
  Where the system says no, the node writes one line in its log and all else works as before.
- **Limits:** 4 seconds, 64 pings at once, 8 of one device. Pings that were cut into pieces are not carried.

The six questions of several servers: nothing is stored, no job, no clock, no file; two versions at once are silent as before.

## Consequences

- Nothing at home can ping a device: an answer passes only if it was asked for.
- A single service answers pings only where the gateway of the phone leads to it itself. Behind another device it stays silent; a whole
  home answers in both cases.
- Windows answers no ping unless it is told to. Silence still does not mean "off".
- The gateway has to be made again to get the setting; an update does that.
- Tried with real tunnels between test nodes, not with a real phone.
