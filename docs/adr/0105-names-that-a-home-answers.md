# ADR 0105: Names that a home answers itself, and no others

Status: accepted, 1 January 2027. Off by default

## Context

A home with a resolver of its own, such as AdGuard Home, Pi-hole or a router, has names that only it knows. A phone away from
home reached them only if its gateway passed every question to that resolver ([ADR 0072](0072-names-that-are-not-answered.md),
"own"). That resolver then hears every name of every device on the gateway, guests included; its limit for one address is
reached by many people; and when it is off, names of the home go to the usual resolver, which is told what stands there and
could invent an answer. Others call the remedy split DNS.

## Decision

- **An administrator writes up to 16 domains and one resolver for a gateway or an exit.** Each domain holds for itself and for
  everything below it. Questions for these names go to that resolver, and all others where they went before, filter included.
- **Nobody else is asked for such a name**, also when the resolver is silent or refuses. The device then hears that it failed.
  This is the opposite of the filter of ADR 0072, which fails open: there the Internet would be lost, here only the home.
- **A device hears only of what it may open**, as with the names of the mesh ([ADR 0034](0034-mesh-names-for-profiles.md)). An
  address of the home becomes that of its service ([ADR 0067](0067-home-address-from-outside.md)), or stays if the device
  may use the whole network ([ADR 0061](0061-whole-home-networks.md)). Any other address that is not of the Internet is
  left out. If nothing is left, the answer has the same bytes as for a name that is not there, costs the home as many questions, and
  comes after the same time, half a second. Addresses of the Internet pass.
- **Only addresses are asked for:** A, and AAAA where A says nothing of the home. Everything else is answered with "nothing of
  this kind" without asking, because lists of services, zone transfers and the like name other things. What the resolver says
  besides the answer is cut off.
- **The names of NeroNet come first.** A domain that holds the address of the console or of a gateway, or the network's own, is
  refused, so the way in never hangs on one home. Where such a name moves below a domain later, that domain no longer counts.
- **Some domains are refused:** an ending of one word unless it is private (`internal`, `lan`, `home` and a few more), because `com`
  would send half the Internet home, as would `co.uk`; the names of addresses (`arpa`, but for `home.arpa`), because asked backwards they list a
  home; and `local`, which devices never ask a resolver for.
- **It holds whatever exit a device has.** The gateway answers these names before they leave for an exit elsewhere.
- **A pass hears none of them** ([ADR 0090](0090-a-pass-for-a-visitor.md)), as before.
- The device checks the address and the domains again by itself: the address is a private one of IPv4. It reports whether the
  resolver answers, and nothing of what was asked. People read on the page of their devices which domains a home answers for them.

## Consequences

- A name that exists, but not for this device, looks like a typing error. The page of the services says what one may open.
- A device that asks over TCP and has an exit elsewhere is answered by the exit, as with the names of the mesh: a gateway can
  read a question before it leaves only over UDP.
- A name of the home with a public address of IPv6 and none of IPv4 is told to everybody on the gateway: it is an
  address of the Internet.
- NeroNet's own apps without an exit do not ask the gateway for names, so they do not have these. Services have names there.
- Guests are on the same gateway, so the home's resolver hears the names under these domains that they ask for.
- Two machines: the choice is kept for each gateway, in the database, so a second gateway of the home needs its own. An older
  device is not offered it, and an older control plane is not told the state twice.

## Tried

`scripts/dev/test-whole-networks.py`, with a phone away from home and a resolver in the home that writes down what it hears. Not
tried: AdGuard Home and Pi-hole themselves, and a real phone.
