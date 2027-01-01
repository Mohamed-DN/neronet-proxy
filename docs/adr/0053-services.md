# ADR 0053: Services, or access to one thing for a time

- Status: Accepted
- Date: 2026-12-22

## Context

The access rules speak of addresses, protocols and ports, and last until somebody removes
them. A person thinks "Anna may see the photos until Sunday". To say that with rules, an
administrator had to know Anna's addresses and the port, write an ACCEPT, close the port to
everybody else, and remember to undo it. Whoever was left out had no way to ask. Tailscale,
Netmaker and Twingate sell parts of this; the time limit is a paid feature in Netmaker.

## Decision

A **service** is a port of a device with a name. A list says who may use it: a person, a
device or everyone, with or without an end. Members see their own services on "My devices",
and may ask for one that is marked as open to requests.

1. **Rules, not a second filter.** A service becomes ordinary rules at the moment the rule
   set is read: an ACCEPT for each device on the list and a DROP for everybody else on that
   port. The nodes, the simulator, the preview and the policy tests judge the same set.
   Nothing is stored twice, and the console's list of rules shows only the stored ones.
2. **What an administrator closed stays closed.** A device that a stored rule drops on that
   port is not let in by a service. The page names the rule that keeps it out.
3. **A service closes its port.** Naming a service takes the port away from everybody not
   on its list, also on an open network. The form says so before saving.
4. **A person means their known devices**, exactly as in [WHOIS.md](../WHOIS.md): the ones
   they signed in on, that an administrator named, or that they added with a store app and
   said only they use. Without that answer such a device has no known person, and an access for
   the person does not open it; the page says so and suggests letting the device in.
5. **An end is an event.** No clock is read while rules are built, because two builds at one
   version of the network map must be equal. A sweep every 5 seconds on every instance
   removes what has ended and moves the version, which nodes fetch as for any other change.
6. **Existence is private.** Members see a service only when they may use it or when it is
   marked as open to requests, and its address only when they may use it. Services in hidden
   sub-networks do not exist for administrators who cannot see those.

7. **From the person, too** (January 2027). "Grant access" beside a member gives one service, or an address of the home that
   has none yet ([ADR 0058](0058-things-of-the-home-network.md)): it makes an ordinary service and an ordinary entry, never a
   rule. It says beforehand what would keep the access from working. What a gateway may open stays a setting of that computer.
8. **Asking without knowing.** A member may ask in their own words for something no page lists. Nothing tells them whether it
   exists. Administrators see the words as plain text; alerts carry only that somebody asks. One waits per person and
   organization, ten a day, and closed ones are deleted after 90 days; the
   activity log has the number of the request, not the words. An older console ignores the table.
9. **No levels here.** NeroNet opens or closes a connection. Looking, using or administering is the program's own matter.

## Consequences

- An access ends up to 5 seconds late, plus the time a node takes to fetch the map.
- One direction is opened. Answers pass because the filter follows connections.
- A service on every device would cost one rule per admitted device: at most 200 services
  with 200 entries each.
- A service names a port, not a program: whatever answers there is what people reach.
- Nothing is published on the Internet. Since [ADR 0092](0092-a-link-for-somebody-who-installs-nothing.md) an administrator can
  open single web pages there, each to whoever has a link that ends.
