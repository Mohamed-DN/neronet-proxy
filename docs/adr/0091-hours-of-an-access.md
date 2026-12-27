# ADR 0091: An access that holds at some hours

Status: accepted. 27 December 2026. Builds on [ADR 0053](0053-services.md), [ADR 0061](0061-whole-home-networks.md) and
[ADR 0082](0082-groups.md).

## Context

"The office computer from Monday to Friday, nine to five", "the console of the children not at night". An access to a service had an
end and nothing else, so somebody had to give it in the morning and take it away in the evening.

## Decision

1. **An access can have hours**: days of the week, from when to when, and a time zone. All of them or none. They stand beside the end,
   which goes on counting, and can be given to a person, a device, a group or everyone. Giving an access again replaces its hours, and
   giving it without hours takes them away.
2. **The clock on the wall of that time zone decides.** 1 is Monday. "To" is not included. A "to" before "from" is on the next day, and
   those hours belong to the day they began: Sunday 22:00 to 06:00 ends on Monday morning. "To" equal to "from" is a whole day from that
   time.
3. **In the nights when the clocks change** the same rule holds. Where 02:00 to 03:00 is skipped, hours from 02:30 begin at 03:00, hours
   until 02:30 end then, and hours from 02:10 to 02:40 do not come that night. Where that hour comes twice, 02:30 comes twice: hours from
   02:30 begin, pause while the clock shows 02:00 to 02:30 again, and go on. Hours until 02:30 end, come back at the second 02:00 and end
   again at the second 02:30. Nobody is ever in while the clock shows a time that was not given.
4. **Outside the hours nobody gets in, not everybody.** The block of the service stays, also on an open network and with nobody left on
   the list.
5. **No clock is read while rules are built** (ADR 0053, point 5). Whether an access is outside its hours is stored beside it. A look
   every 5 seconds on every server writes only what is wrong and moves the version of the rules once, in the same transaction. A server
   that starts looks once before it gives out a map.
6. **The person is told the hours**, open or closed, and not that they have no access. When another way in has no hours, none are shown.
7. **The nodes know when an access ends**, so that hours close also while this server is off. An access that opens then waits for the server.
8. **The policy tests judge an access as if it held at every hour.** A test that says "nobody" refuses one that opens tomorrow, and a test
   that says "gets in" does not fail at night and stop changes that have nothing to do with it.

## How

`service_hours_outside(days, from, to, zone, at)` in the database is the only place that knows the definition. PostgreSQL knows the time
zones and their changes, and the clock is that of the database. The insert, the look every 5 seconds and the tests call it. A zone that a
later PostgreSQL does not know any more counts as outside, and the other entries go on.

`service_hours_closes` gives the first moment after another one that is outside. It looks at the moments at which hours can close, which are
their end on the clock of each day and the jumps of that clock, and asks the function above. So hours that touch or overlap are one, and
hours that never close have none. It was compared with a look at every minute, for nine kinds of hours in six time zones around the changes
of their clocks. The moment is stored in `closes_at`. The look every 5 seconds works both states out again and writes them where they differ,
so a clock that stood wrong, or new rules of a time zone, are put right too.

An access ends at `expires_at` or `closes_at`, whichever comes first. The rule that lets a device in carries the last end of all the ways
in that it has (`until`, whole seconds, rounded down), and none when one of them has none. The same stands with whoever may use a whole
home network and whoever may ask for a screen. Only a node that says `rule-end-v1` gets the field, since an older one passes over it and holds to the map without an end. For a phone
with a profile that is its gateway. The compiled rules on the pages leave it out.

The view `service_admissions` leaves out what is outside its hours. Whoever decides who gets in reads it already: the rules, the whole home
networks and who may ask for a screen. `service_admissions_all` keeps all, with the hours, for what tells or counts:

| Reader | An access outside its hours |
| --- | --- |
| Rules, whole home networks, screens | is not there |
| The list for administrators | is there, with no device that gets through |
| The services of a person, and why one does not open | is there, closed because of the hours |
| The policy tests | is there, as at its hours |
| A request that a group or "everyone" answers | answers it. Otherwise it would depend on the time of day at which somebody was let in |
| The groups that still let somebody in after their own access was taken away | count: they will let them in again |
| Where a group is used, groups on a file server with spaces, the limit of entries | count, as they read the table |
| The way to a file space | counts: the hours that an administrator gave are not replaced by an access without them |

A new access begins in the right state. The look also runs while a new version is on trial (ADR 0078), as for ends: the gateway lets devices
in meanwhile, and a trial can last.

An open connection ends as with an access that reached its end: the node holds every packet to the new rules, so nothing passes any more, and
connections into a home network are closed. It takes up to 5 seconds, plus the time a node needs to fetch the map.

## Not done

- No line in the audit trail when hours begin or end. There would be two a day for each access, and the hours stand in the line of who gave it.
- The previews show the rules as they are at the moment of a change, and not what opens later.
- A node that does not say `rule-end-v1` keeps an open access until it hears from the server again, or lets go of its map after a day.
- Holidays, and more than one span in one entry. Two groups with different hours do the second.

## Going back

An update that goes back starts the old server on its own data, which this version never touched (ADR 0078): what was given since is gone, and
what is there has no hours. If the older version knows hours too, its first look puts every state right, seconds after the start. So it
does after a restore from a backup.

An older program that somebody puts by hand on a database that has hours reads the same view, but nothing turns the states any more: what was
closed stays closed, and what was open stays open at every hour until it is taken away. Give no hours there, or take those accesses away first.

## More than one server

Every server looks. They compare with the clock of the one database, and the second one that comes to an entry finds it right and does not
move the version.
