# ADR 0097: Survival mode

Status: accepted for the server's part, switched off by default. 27 December 2026. Builds on
[ADR 0096](0096-a-relay-that-waits-for-home.md) and [ADR 0087](0087-telegram-from-outside.md).

## Context

While a server at home is dark, its devices go on with the map they have. Nobody can block a lost phone, and a device that got another
address is not found again. A second server with a copy of everything would solve that, and could also let in whom it likes.

## Decision

Three parts, each with keys of its own: this server, a small stand-in elsewhere, and a judge that says whose turn it is.

1. **The stand-in can only take away.** It never adds, widens or erases. The devices enforce that: they take from it only what is also in
   the last map of this server.
2. **The judge gives command with a signed grant** of an hour at most, with a number that only rises. One kind keeps the network going. The
   other, given after an administrator asked for it, also lets the stand-in block.
3. **The box.** Every five minutes, and soon after each change, the stand-in gets what it needs in two sealed parts, one for each kind of
   grant. Half of each key is at the judge. What goes in is named field by field in `StandInBox.js`. A device shows the stand-in a
   credential that counts nowhere else.
4. **After each start** this server asks the judge and the stand-in who commands before it answers anybody, for 60 seconds at most, also
   without internet.
5. **The list** of what was closed is applied here once, in one transaction with how far it was read. Without a grant of the second kind
   it closes nothing. While it is not read to its end nobody can be added, and command does not come back by itself.
6. **What a blocked person made here meanwhile waits**: devices, people, roles, rules, access. An administrator of the platform says yes
   to each. What cannot be stopped is listed. A person lifts what was closed, by its number; nothing lifts itself.
7. **After a restore** the list is read again from its start, and the higher number counts.

## What it costs

A message each minute to each of the two, and a box of the size of the maps of all devices. An administrator who was blocked on the
stand-in by mistake, and is the last one, comes back in with the command on the server.

## Not done

- No page in the console yet, only the routes under `/api/stand-in`.
- Profile devices know no stand-in: they go on through their gateway.
- Tried with a judge and a stand-in of the tests, not yet with the real ones.
