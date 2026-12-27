# ADR 0093: "Gets through?" shows an administrator where the way of a person to a service ends

Status: accepted. 27 December 2026. Builds on [ADR 0079](0079-why-a-service-does-not-open.md),
[ADR 0053](0053-services.md) and [ADR 0082](0082-groups.md).

## Context

"Does not open?" answers whoever cannot open a service. Whoever runs the network hears "Anna cannot see the photos" on the
phone and has no such button for Anna: the answer lies on the pages of devices, services, rules and sub-networks, and somebody
without technical knowledge does not know in which order to look.

## Decision

On the map, "Gets through?" ("Arriva?") takes a person and a service and draws the way as a line with four stops: the person's
device, the access, the computer, the service. Stops that are passed are filled, the one where it ends has the sign of its
reason (blocked, or interrupted), with one sentence and one button that repairs it. The map marks the device and its connection to the computer.

1. **The same check as ADR 0079**, asked for another person: `POST /services/:id/checks` with `person`. The computer is asked
   with its next heartbeat, as there. No table and no migration: the row belongs to the administrator, `found` holds the answer.
2. **The way is that of one device**, the one that gets furthest: with an access, not held, connected, closed by nothing, in this
   order. A person with a phone that gets through needs no word about the tablet in the drawer.
3. **A stop answers for itself.** A device that is blocked or waits for approval ends the way at the device, a held computer at
   the computer. The stop "access" is for no access, a rule, sub-networks that are not connected, a version that is too old
   for a whole home network, and the hours of a service.
4. **The repair is what the pages do already.** An access is given with the route of the services after a question with both names,
   for one week as on their page. Everything else opens the page where it is done, and the way is looked at again on coming back.
5. **What sleeps can be woken** when it is a thing of the home network that may be woken (ADR 0073) and did not answer. The order goes
   as for a program with a key (ADR 0084), once for each look, and stands in the log. ADR 0073 lets only a visitor wake; an
   administrator could already do it with a key or an access of their own.
6. **Person and service stand in the address**, so that the page can be sent to another administrator and Back works.

## What an administrator may learn

- Only administrators may ask, and only about people and services of their organisation. The rest is refused as elsewhere.
- Nothing the pages do not show them already: the devices of the person with their last word, what lets the person in, and which
  rule closes it.
- What lies in a hidden sub-network does not exist for whoever may not know of it: no service, no device, no access that is there only
  through such a device, no number and no reason. A person whose only device is hidden has none here. The answer that somebody got while
  hidden sub-networks were open to them cannot be read after they were closed.
- An answer is read by who asked, as long as they are an administrator. It is never sent to the others, and is deleted after an hour.
- At most 10 looks a minute, counted for who asks. The person loses none of theirs.
- Looking is not written to the log, as reading the pages is not. Giving access and waking are.

The answer for the person themselves is what it was.

## Limits

- Those of ADR 0079: the network between the phone and the computer is not tried, and UDP and whole home networks have no program
  to ask. The line then says that it cannot be seen.
- The computer that carries a service cannot be woken, only a thing beside one.
- Nothing starts a program that stopped. The sentence says on which computer to look.
- A device of which nobody knows whose it is counts for nobody, although an access for everybody may let it in.

Built for one server, ready for several: the wish to wake is in the database, is handed out once under a lock on its row, and counts by
the database's clock. An older server ignores `person` in the request and answers about the administrator themselves, or with 404.
