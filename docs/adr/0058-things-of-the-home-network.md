# ADR 0058: Things of the home network, one at a time

- Status: Accepted. [ADR 0061](0061-whole-home-networks.md) adds the whole network, with a consent of its own
- Date: 2026-12-23

## Context

A printer or a camera cannot run NeroNet. The usual answer is a subnet route: a device at
home hands its whole network to the others. That brings three problems into a home:

- Most homes use the same few address ranges. Away from home, `192.168.7.60` is often a
  device of the network the visitor sits in, and the two cannot both be reached.
- It opens everything in the house to reach one printer.
- Each device that wants to use it has to install the route. A phone with a store app gets
  that only with a new profile.

NeroNet stores subnet routes and hands them to nodes, but no node installs them.

## Decision

A thing of the home network is a **service** ([ADR 0053](0053-services.md)) whose port, on
the address a device beside it has in NeroNet, leads to one address and port of that
device's home network.

1. **One thing, one port.** Nothing else of the home network can be reached, and no address
   of it is routed, so equal ranges in two homes do not meet. It works with every device
   that reaches a service, a phone with the WireGuard app included.
2. **Who may use it is the list of the service**, with the same end dates and requests. The
   node takes the port and its rules from one network map: a port that is taken away closes,
   with its connections, before the new rules hold, and a new one opens after them. Each
   connection is held to the rules by the address it comes from, also when it did not pass the
   tunnel, and ends when they change against it. A node that is out of the network, or whose
   map is too old, closes everything.
3. **The machine consents, not the console.** `SOVEREIGN_LAN_NETWORKS` on the device names
   the private IPv4 networks it may open; empty, the default, is none. The node refuses
   everything outside them whatever the console says, so a console in the wrong hands cannot
   use a device to enter a network nobody offered. The machine's own addresses are not things
   of its network, so its own programs are not offered with it. A node in a container cannot
   know the address of the computer around it, and the guide says so.
4. **No command for it.** The guide of `neronet-server`
   ([ADR 0054](0054-a-server-without-a-terminal.md)) has a button that offers the network
   the server is in.
5. **The console says what is wrong.** The device looks every five minutes whether the thing
   answers, and reports only that: it answers, it does not, the port is taken, or the
   network is no longer offered.
6. **The server picks the port**: the usual one of the thing if it is free on the device,
   otherwise the next free one from 20000.

## Consequences

- The thing sees every connection as coming from the device at home, not from the person.
- The device passes bytes on and reads none of them. It cannot tell a harmless request from
  a harmful one: whoever is let in to a camera can try its password.
- Between the device and the thing the traffic is as the thing speaks it, often in the clear,
  as at home without NeroNet.
- TCP only. A camera that sends its picture over UDP has to be asked for it over TCP, and
  programs that search the network for printers (AirPrint, Bonjour) find one only where
  [ADR 0110](0110-printers-that-phones-find.md) tells them: elsewhere its address is typed in once.
- A thing whose address changes stops answering. It needs a fixed address in the router.
- A web page of a thing that sends the browser to its own home address does not work from
  outside.
- At most 64 things for a device and 128 connections to each, 16 of them from one device; one that is quiet for 30
  minutes ends, or for one minute when a side has said everything. A device that has all its
  places loses the one that was quiet longest, if that is a minute or more, to a new one.
- The device can be any `sovereign-node` that has the setting. The apps do not have it.
- Tried with programs that stand in for the thing, not with a real printer or camera.
