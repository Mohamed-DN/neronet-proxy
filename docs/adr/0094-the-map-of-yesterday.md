# ADR 0094: The map shows what was connected at a past minute

Status: accepted. 27 December 2026. Builds on [scoped statistics](../scoped-metrics.md) and [ADR 0029](0029-device-apps-and-profile-gateway.md).

## Context

"Was the NAS on yesterday evening?" had no answer, though the server knows it: for the charts it writes one row a minute for
each device and keeps it for 169 hours. Only sums were ever shown.

## Decision

The map has "Past" beside "Map" and "List". Under the map a slider goes through the 24 hours of one of the last 7 days, in the time
zone of the reader. The stops show the states of that minute.

- `GET /api/stats/past?from&to` sends for each device its state at the start and then only the changes, and the times without
  samples. A window has at most 25 hours, the longest day there is: 500 devices for a day are about 1 second and 125 kB (16 kB
  compressed), so the console asks for one day at a time.
- The state is blocked, connected or not connected, as sampled. A phone or computer with a store WireGuard app sends no
  heartbeat, so migration 151 adds `handshake_live`: connected by the last handshake, with the three minutes of the live page.
  `is_live` keeps its meaning. NULL is "not measured".
- A time without samples is hatched and says "not measured". The server was off or could not write, and no device is called off.
- The moment stands in the address (`?at=20261226T2040Z`, UTC), so it can be sent to somebody.
- It cannot be taken for the present: another ground, a bar over the map with the day and the time, no connections, no details, no
  blocking and no editing. Until the past is read, the stops say "not measured" and never the states of today.

## Who may see it

Whoever sees the device on the map today, by the rules of the charts (`sampleVisibility`): a sample counts only if it has the
organization and the person that the device has today, and was not taken in a hidden sub-network, unless hidden groups are unlocked.
Otherwise the device is "absent", as one that did not exist yet: the answer does not tell which. When the server did not
measure is the same for everybody.

Nothing is kept longer or more often than before, but more of it can be read. The charts give sums. This gives, for the device of
each person, when it was on, minute by minute for 7 days, to owners, administrators, network administrators and auditors. In a
family that shows when somebody was awake or at home. So the Privacy page of every person says it, and so do the guides. New in the
database is one yes or no for the devices with a store app.

## The switch

Whoever runs the server can turn it off on the Privacy page, for everybody and at once: `privacy_settings.show_past`, in migration 151.
An update leaves it on.

- Off, `GET /api/stats/past` answers 403 `past_off` to every role, and the map has no "Past". The person who turned it off cannot
  look either without turning it on, and the log says so. Everybody reads on the Privacy page whether it is on.
- On again, it begins at that moment (`past_since`): what happened while people read that nobody sees it stays hidden, and so
  does what was before. That time is hatched like one that was not measured.
- Off, `handshake_live` is not written, because nothing else reads it. The other samples go on for 7 days, as before this decision:
  the charts of traffic and devices are made of them. Whoever can read the database can still read them there.
- Off, the charts still tell those who may see them how many devices were connected at each moment. In a home with two or three
  devices that count can be enough to tell who was on.
- A backup brings back the setting it was made with.

## What it does not know

- Which devices were connected to each other. That was never kept, so it is not drawn.
- Names, lines and gateways of then: they are the ones of today. A device that was deleted took its samples with it.
- Why a device was blocked. One that waited for an administrator is in the samples as blocked.
- The exact second. A device counts as connected for a minute after its last heartbeat, one with a store app for three minutes after
  its last handshake, and the sample comes up to a minute later.
- Store apps before the update: "not measured".

## For several servers

The state is in the database and the time is the database's. Only the leader samples. An older version beside a new one writes
NULL in the new column, which reads as "not measured".
