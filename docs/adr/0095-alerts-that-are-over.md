# ADR 0095: What needs a hand now, and the alerts that are over

Status: accepted. 27 December 2026. Builds on [ADR 0056](0056-alerts-outside-the-console.md) and [ADR 0094](0094-the-map-of-yesterday.md).

## Context

An alert says only its kind and a number, because it passes through others on its way. Whoever opens the console after it wants two
answers: what is it, and what was it if it is gone already. For the first they had to look through several pages. For the second there
was nothing: what an alert was told for is forgotten as soon as it is over.

## Decision

`GET /api/alerts/log` answers `{ now, past }`.

- `now` is read at that moment from the query that decides what rings (`AlertService.OPEN`), so the page and the alerts cannot
  differ. The same thing of the same kind is one line with its count.
- `past` is read from `alert_log` (migration 153). Once a minute, after the alerts were sent, the server writes down what began and
  what is over. One that comes back within an hour goes on in the same line, so a device that comes and goes does not fill the page.
- Each line has its kind, when it began, when it was over, and what it leads to: a device, a service or a person.
- The log is written by itself. If it cannot be written, alerts go out all the same.

## Who may see it

Whoever would be told of it, by the same rule in the same function (`AlertService.concerns`), in the organization they work in. Nobody
sees the line about themselves becoming an administrator, and who had their password changed sees that one alone.

- The table holds no names. A name is looked up when somebody reads, for what still exists and is not hidden.
- What is in a hidden group is neither in `now` nor in `past`, also if the device was hidden later. Within a minute its
  lines are deleted, so they are gone when it is shown again, and at once if it is deleted meanwhile. One alert rings all the same: that a
  device of one's own was let in, to the person whose it is.
- That a device did not answer tells when it was off. While "Past" is turned off on the Privacy page those lines are not shown, `now` says that
  it is silent and not since when,
  and after it is turned on again only those that began since, as on the map.

## How much is kept

7 days, and at most 500 lines for each organization. Whoever can cause alerts can cause many, and then the oldest go first. The
audit log is where nothing may be missing, and this is not it. The Privacy page of every person says what is kept.

## What it does not know

- To the minute at best. What begins and ends within one may ring and leave no line.
- `since` is when this server saw it first, not when it happened.
- What happened while the server was off, except that it was off.
- After a start the silence of devices is not known for 10 minutes. Until then it is neither in `now` nor in `past`.

## For several servers

The state is in the database and the time is the database's. A unique index allows one open line for each alert, so any number of
servers may write at once. An older version beside a new one does not know the table and writes nothing in it.
