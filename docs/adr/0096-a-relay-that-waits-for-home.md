# ADR 0096: A relay that waits for home

Status: accepted. 27 December 2026. Builds on [ADR 0022](0022-modular-transports.md) and
[ADR 0051](0051-direct-paths-and-relay-limits.md).

## Context

A server at home goes dark: no power, or no line. Two devices with a direct path do not notice. They hold their map for a day and change
their keys between themselves. Two devices on a relay that stands somewhere else lost each other after 60 seconds, because that is how long
the relay believed its list of devices. The list is short-lived so that a blocked device is out soon, which matters only while somebody can
block one.

## Decision

1. **The list has two lives.** `max_staleness_seconds` (60) while the server answers, `max_silence_seconds` (3600) while nobody does.
   Both come from the server. The relay never goes past an hour, whatever it is told, and a server from before gives no second life.
2. **Only silence counts as silence**: no connection, no answer in time, or a gateway that says 502, 503 or 504. A failure of the server, a
   redirect or a certificate that the relay does not trust leaves the 60 seconds.
3. **Refused is refused at once.** After 401, 403 or 404 the list is empty and every session closed. Before, the list ran out first.
4. **Counted from the last good answer**, by the clock that nobody can turn back and by the one that goes on while the machine sleeps,
   whichever says more. The list is in memory only: a relay that starts anew admits nobody until the server answers.
5. **It is said.** The relay writes when the longer life begins and ends, and tells the server with its first question that is answered. That
   is an entry in the log (`RELAY_LIVED_ON_OLD_LIST`).
6. **The server's own absence says nothing about the nodes.** For two minutes after a start the last known relays of each node count, up to a
   day old. Before, the first map after a longer absence named none, and every pair on a relay was silent until both had reported again.

## What it costs

A device that is blocked while the relay cannot hear the server, and the server cannot reach the relay, can go on using the relay for up to
an hour. It is a way for sealed packets and no more: the other devices drop the blocked one as soon as they hear of it, and those that do
not hold a map of up to a day anyway. `NERONET_RELAY_ADMISSION_MAX_SILENCE_SECONDS=60` gives the old behaviour back.

## Measured

`scripts/dev/net-bench.py`, Linux network namespaces, 10 ms each way, both nodes behind carriers and on a relay. Simulated.

| | Before | Now |
|---|---|---|
| Server off, both on the relay | silent after 60 s | no silence in 110 s, with a restart of each node (2 s) |
| Server back after 110 s | 15 s of silence | none |
| Device blocked, server off 4 s later | | out, and stays out after its restart |
| Device blocked while only the relay hears nothing | | out after 1.5 s: the other end closes it |
| Credential of the relay changed | sessions closed when the list ran out | closed within 2.5 s |

## Not done

A server that stands in for the one at home. It is the next step, and needs the nodes to know it.
