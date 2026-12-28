# ADR 0098: A hidden group belongs to an opening password

Status: accepted. 27 December 2026. Builds on [ADR 0021](0021-sub-networks-and-drop-rules.md),
[ADR 0025](0025-versioned-audit-content-integrity.md) and [ADR 0031](0031-device-groups-and-linked-networks.md).
Where an earlier ADR says "the root tier" sees what is hidden, this one holds.

## Context

A hidden group (in the console: a hidden segment) is shown only to a session that was opened with an opening password. An
organisation has several people who run it, each with their own opening password. Each hidden group needs to say which of
them it is for, without saying to anybody else that it exists.

## Decision

1. **A hidden group is open to the opening passwords for which it was opened**, not to the organisation. Each opening password
   has a random word of its own, its place (`users.hidden_place`). `hidden_openings` says which groups a place opens.
2. **The database makes the place**, by a trigger, whenever an opening password is written, by hand too. A new opening password
   is a new place that opens nothing. Whoever changes theirs while their session is opened takes the place along.
3. **A new hidden group, and a group made hidden, is open to whoever does it.** A split of a hidden group stays open to the same
   places. A group that is shown to everybody loses its openings.
4. **One word stands for a reader everywhere:** the place of an opened session, or "none". "Everything" is for the server's own
   work (rules compiled for the devices, alerts, checks) and its commands. No session is given it.
5. **An opened session whose place opens nothing gets the answers of an ordinary session**, where they would otherwise tell that
   others have something hidden: same status, same body, no count, no gap in the numbers.

## What a session sees

An ordinary session sees nothing hidden. An opened session sees the hidden groups of its place and what is in them: devices,
services, links between groups, honeypots, history, and the log entries about them. It does all there as before, within its
role. What is hidden from it is, for it, not there.

## What no session sees

- The numbers of the log in its chain, the fingerprints of its entries, and how many entries there are. The check of the chain
  runs on the whole log and answers only whether it holds. An export from the console says always that it is not complete.
- Entries about hidden passwords and the erasures they start, except a person's own, shown to their opened session and only since the
  opening password they have now.
- Entries about something deleted from a hidden group before its group was written down.

The whole log is a command on the server, `scripts/export-log.js`. The entries, their chain and its check do not change.

The signed list of devices names all of them. No session is given it, and what an owner signs from the console are the devices
that they see; the whole of it is `scripts/device-list.js` on the server ([ADR 0047](0047-signed-device-list.md)).

The copies sent to a SIEM leave out what is about something hidden, and every entry about hidden passwords (`VAULT_*`,
`DURESS_*`, `AUTH_STEGANO_*`). They carry no number and no fingerprint of the chain, like a file from the console. Adding, changing or removing a destination leaves a line in the log; of a web address it keeps
the host only.

## What a device and an app are told

- An app or a device opens no hidden groups. It is offered no hidden exit or relay; the exit it has already stays.
- A revoked key goes to the devices of the same organisation. The key of a device in a hidden group goes to those that could
  have it: its group, the groups linked with it, the gateways and the two ends of an exit, now or within the time in which
  revocations are told (`knew_before`, migration 165). Where it is not known who could have it, every device is told: a tunnel
  that stays up is worse. Keys revoked before the update go to every device until they expire, 24 hours later.

## Passing a group on

| What | Who | Effect |
|---|---|---|
| `POST /api/compartments/{id}/openers` `{"user_id":"..."}` | an owner or administrator who has the group open | opens it for the opening password that this member of the organisation has now |
| `DELETE /api/compartments/{id}/openers` | the same | closes it for every other opening password |
| `node scripts/hidden-groups.js list` / `give <group id> <user name>` | whoever runs the server | shows every hidden group and who opens it; gives back one that nobody opens |

The answer of the first is the same whether that person has an opening password or not: it must not tell. They find out by
opening their hidden groups. The entries about these actions are shown to who did them, in an opened session; those of the command are in the export.

A person who leaves the organisation, or whose account is deleted, no longer opens its groups. The groups and their devices
stay.

## The groups of today

At the update, a hidden group goes to the owners and administrators of its organisation who have an opening password then, and
to the platform administrators of that organisation who have one. A group that nobody gets this way stays hidden and works as
before; `hidden-groups.js give` opens it.

## Answers that say the same for everybody

- A group that is not hidden and open to the caller is "not found", whether or not it exists.
- A group out of sight does not take a name away: two hidden or shown groups may have the same name, and the internal short
  name of a hidden group gets an ending. New groups are numbered after those the caller sees.
- A policy test about something hidden is not listed. It still holds: a change that breaks it is refused, without naming it.
- The list of devices that cannot do the post-quantum handshake always says that there may be more.
- A name that cannot be taken is refused with the same words, whether something seen or hidden has it, had it until lately, or
  computers look for it by themselves.
- A device, gateway, exit or segment out of sight that a request names by its id is answered as one that is not there, to the
  owner of the device too.
- Who would lose their way of connecting by a change is said of the devices in sight. The others neither stop the change nor
  are mentioned.
- Setting hidden passwords answers alike whatever is stored. A new one that equals another hidden one of the account takes its
  place, and `remove` takes hidden ones away. Both ask for the current password.

## What the password for that destroys

The duress password for hidden groups (`pwd_stealth`) is not bound to places. Used by an owner or administrator, at the
sign-in, where the hidden groups are opened or where the own password is asked again, it destroys **every** hidden group of the
organisation with its devices, also those that their opening password does not open. It does so only where the organisation has
these passwords on; elsewhere it is a wrong password. No session is told how much it took.

## Consequences and limits

- **A group can end up open to nobody:** its holders changed their opening password from an ordinary session, removed it, left
  or lost the account. Only the server command opens it again.
- Somebody who runs the organisation and has a group closed to them cannot move, block or remove one of its devices. Blocking
  or removing a person still stops that person's devices in it.
- Hidden is hidden in the console, not in the network and not from whoever runs the server, the database or a backup.
- Names of devices and services, and addresses, stay unique in the whole network. Whoever picks one that a hidden thing has is
  refused.
- A new list signed from a session takes the hidden devices off it, and a changed way of connecting can cut them off, without a
  word about it.
- A rule can name an address. It works whether or not its writer sees the device there, and whoever reads the rules reads it.
- **Deleting a hidden group drops its devices into the default group.** If that one is not hidden, everybody sees them.
- Whether an entry of one's own about hidden passwords is shown compares the time of the entry, which the server process sets,
  with `hidden_place_since`, which the database sets.

## Built for one machine, ready for several

1. **State only in memory?** The key that makes the ids of log rows in an answer. It differs per process and only tells rows
   apart. Places and openings are in the database.
2. **A job that must run once?** No new one. The migration and the command may be repeated; the command writes a log line each
   time.
3. **Who am I?** A place is a random id kept with the data.
4. **A local file?** None that the server needs. `export-log.js` writes where its caller says.
5. **Which clock?** One comparison uses two, see the limits. It decides nothing but whether a person is shown their own entry.
6. **Two versions at once?** The migration adds columns and a table. An older version does not read the openings and goes by the
   opened session alone: the rule above holds once every server runs the new one. An opening password it writes still gets a new
   place, from the database.
