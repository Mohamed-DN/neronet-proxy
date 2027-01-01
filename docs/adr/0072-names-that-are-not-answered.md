# ADR 0072: Names of trackers and dangerous sites that a gateway does not answer

- Status: Accepted; built, tried with a simulated phone, not yet on a real one
- Date: 2026-12-24

## Context

A phone with the WireGuard app asks its gateway for every name ([ADR 0034](0034-mesh-names-for-profiles.md)), and so does
whoever reaches the Internet through an exit. The gateway can therefore refuse the names that serve advertising, follow
people or cheat them, for every app on the phone and without a program on it. Two things speak for care. Such a filter
sees what people look for, and a wrong entry breaks a page. And many who would want it have AdGuard Home or Pi-hole at
home already: two filters in a row leave nobody able to say which one closed a page.

## Decision

1. **Off, for each device, until an administrator chooses.** A gateway or an exit filters nothing, filters with lists, or
   passes every question to the filter of its home. Never two of these. The choice is made for each device because a filter
   at home is only near the device at home. It is written in the audit log.
2. **What is asked is not written anywhere**, not counted, and not told to the control plane. The device says how many names
   its lists hold and whether its filter works.
3. **The lists are HaGeZi's**: advertising and trackers, the same more strictly, and dangerous sites. They are under the
   GPL-3.0, so they are not part of this repository or of a package: the server fetches them as they are published. Lists from
   an address that somebody types are not possible, and nobody can add a name to block: with that an administrator could
   close pages for a person who would not know why. An exception can be added.
4. **The server fetches, the devices fetch from the server.** Whoever publishes the lists sees one server once a day, only
   while somebody uses them, and never a device. The network map names each list by the hash of its text; the device checks
   it and keeps the list on its disk.
5. **It fails open.** Until a list is there, names are answered. A newer list that is missing, broken, far smaller than the
   one before or not the one named leaves the last one in force. A filter at home that is silent rests for
   half a minute at a time while the usual resolver answers. The page says each of these. A home without the Internet because a small
   computer is off would be worse than an advertisement.
6. **The names of the network come first.** No list touches those, nor the names of the server and the gateways. The public
   name of something at home ([ADR 0067](0067-home-address-from-outside.md)) is looked at after the filter, so it leads
   there with either.
7. **A blocked name has no address**, with five minutes to remember it. It is not "no such name": resolvers take that for
   everything below it too (RFC 8020), where an exception may be. An answer that leads through a blocked name (CNAME) is
   blocked as well, because trackers hide like that. Firefox is told not to send its names elsewhere, by the name it asks for
   that.
8. **The filter at home is an IPv4 address of a private range**, on any port, and the device checks it again. A control plane
   in other hands must not be able to send the names of a home to a stranger, nor to a program on the device itself.

## Consequences

- A device keeps a hash of 8 bytes for each name. All three lists, 490,333 names on 24 December 2026, take 5 MiB and load in
  0.4 seconds; one question takes less than a microsecond.
- Whoever resolves elsewhere is not covered: NeroNet's own apps without an exit, a phone with the VPN off, a browser with a
  secure DNS chosen by hand, iCloud Private Relay. The page says so. Nothing outside is blocked to force them.
- A device that chose an exit on another machine resolves there, so the choice of the exit counts and not that of its gateway.
- Whoever wants only the names of the home from the resolver at home, and not every name, takes [ADR 0105](0105-names-that-a-home-answers.md)
  instead.
- The filter at home sees the gateway ask, not each device, and shows them as one.
- `SOVEREIGN_NAME_LISTS` names another place with the same files, for a server without the Internet. The connection there is
  what vouches for the lists, so it should be https: with plain http, anybody on the way can change them. A device may
  fetch the lists 12 times in an hour.
- One name that the filter at home does not answer goes to the usual resolver, and says nothing of the filter. Only a
  question of the gateway's own decides whether the filter rests, and only one ends that. A refusal counts as no answer
  when the gateway's own question is refused too, because Pi-hole refuses everything over its limit.
- A person whose devices ask a filter in somebody's home reads so on the page of their devices, because whoever runs that
  filter can see the names.

## Tried

`scripts/dev/test-whole-networks.py` has a phone with the WireGuard protocol away from home, lists from a stand-in, and a
filter in the home that is then switched off. The real lists were fetched once by the server's own code and loaded by the
device's. Not tried: AdGuard Home and Pi-hole themselves, and a real phone.
