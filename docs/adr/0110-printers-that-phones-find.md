# ADR 0110: Printers that phones find by themselves

Status: accepted, 1 January 2027

## Context

At home a printer calls into the network what it can do, and the phone lists it (Bonjour, AirPrint). That call does not leave the home,
so a printer opened as a service ([ADR 0058](0058-things-of-the-home-network.md)) worked only for whoever typed its address in, and an
iPhone has no place to type one. Passing the calls on between networks would bring every device of a home to everybody, and a phone with
a store app would not hear them: its tunnel carries no multicast.

Phones have a second way: they ask the resolver of their network for printers under the network's ending (DNS-SD over ordinary DNS, RFC
6763). The profile of a phone has the resolver of NeroNet and that ending already.

## Decision

- **The gateway's resolver answers that question** under the ending of the network, for `_ipp._tcp` and what AirPrint asks for.
- **Each asker hears only of the printers it may open**, by the same rule as for the name of a service
  ([ADR 0062](0062-names-for-services.md)). To the others the question has the answer of a name that does not exist.
- **The printer is asked what it can do**, over IPP, by the node that leads to it: when it is opened and every hour; one that is off is looked for every minute, and what answers without being a printer is asked every hour too. Of an answer only a few short texts are kept. No multicast,
  so it works from a container too. What it said is kept while it sleeps, and never wakes it.
- **Only a service on port 631** is asked, and only one that says it takes what an iPhone sends without a driver (`image/urf`) is told of.
- **Nothing of the home goes along**: no address, no page of the printer, no serial number beyond the identifier that AirPrint needs.
  What a printer says is cut to short plain text, because any program could stand there.

The six questions of several servers: what a printer said is in memory alone, and each node asks again after a start; two at once say the
same; no clock, no file, no job that must run once.

## Consequences

- Nothing new to switch on, and no new profile: a printer that is a service appears.
- It works where the gateway of the phone is the device that leads to the printer. Behind another device, and in a whole home
  ([ADR 0061](0061-whole-home-networks.md)), a printer is still added by its address.
- A queue on a print server with a path of its own is not found.
- The name in the list is that of the service. Between the gateway and the printer the page travels as at home, in the clear.
- Tried with a program that stands in for the printer, in a home behind real tunnels. **Not tried with a real iPhone or a real printer**:
  that an iPhone asks this question through the WireGuard app follows from how both are described, and is to be seen.
