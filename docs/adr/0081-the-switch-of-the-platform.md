# ADR 0081: The switch that erases the platform is set, turned off and announced

Status: accepted. 26 December 2026. Builds on [ADR 0056](0056-alerts-outside-the-console.md) and
[ADR 0060](0060-the-last-administrator.md).

## Context

A platform administrator can have the server erase itself when nobody checks in for a time they choose. It could be set only
through the API and replaced, never turned off, and nothing was said before it acted: silence was meant for the switch of a
person, whose account others may watch. Here it only meant that whoever forgot it lost everything.

## Decision

1. **Off until somebody turns it on.** An update turns nothing on. One that is set goes on as it was, and is now announced.
2. **Turning it on, changing it and turning it off** are done on one card, by a platform administrator who gives their own
   password again; whoever signs in through the company signs in again. Turning it on also takes a phrase, typed twice, and the
   dialog says what is lost. The least is 7 days; one that was set to less goes on. Turning it off opens nothing new: replacing
   it by one with another deadline took the same password.
3. **Checking in** takes the phrase, as before.
4. **Every change is told** to all platform administrators as an alert, also to whoever made it, since it may be somebody else
   with their password. It is in the audit trail too. The switch goes with the account of whoever set it, and that is told as well.
   Not when that account goes by a duress password: an alert could show up on a second phone in the same hands. The trail has it.
   The last administrator's account is locked then and not deleted, and the switch stays: with nobody left to check in, the
   server erases itself at the deadline.
5. **It is announced in three places**, to platform administrators only:
   - an alert each day on their phones and computers, from when a quarter of the time is left, a week at most;
   - a red line on the overview, from the first alert on, with a link to the check-in;
   - the card itself, always, with the date. When no platform administrator receives alerts, the card says so, and
     setting the switch takes a tick for it.
6. **Once it erases, it cannot be stopped.** A server that stops half way goes on when it starts again.
   Only a restored backup from that moment gives the switch its time again.

## What never sets it off

| Event | What happens |
|---|---|
| The server was off, for minutes or months | The time away is given back, never more than the whole time |
| The clock jumps ahead or back | The same: the sweep looks each minute, and a step over five minutes moves the deadline with it. A step right after that is seen too: only a switch that was looked at within five minutes is due |
| A backup is restored | The switch gets its whole time again, a day at least. Its web address is taken off: this may be a copy beside the real server |
| An update goes back to the version before | The switch has a week at least |
| The database cannot be read, or the time away cannot be given back | Nothing is erased in that round |
| Two servers or two rounds at once | One lock, and the row is looked at again behind it |

Alert and red line wait too while nothing has looked at the switch for five minutes: its date may still move. The first two rows
hold for the switch of a person as well.

## What it erases

Every table of NeroNet but four, and its keys in Valkey. `modules/nuke/platformTables.js` names both kinds, and a test fails
when a migration adds a table that is in neither list. A table that is not ours is left alone.

It is one `TRUNCATE` without `CASCADE`: all or nothing, and the space on the disk is given back. When something stands in its way
for five seconds, four times, or a table of another program points to ours, it goes table by table. Valkey is cleared before and
after.

What stays:

- `_migrations`, the version of the schema, and `mesh_epochs`, counters that must never go back;
- `server_alive` and `server_disk`, which say that the machine runs and how full its disk is;
- the switch itself until everything else is gone, so that an erasure that was cut starts again;
- the keys in files that make this server the one it is: `control_plane_x25519.key`, `audit_checkpoint_ed25519.pem`,
  `peering_identity.pem`. Another key would be another server.

The empty default organisation is made again in the same step, so that the server can start. At its next start it makes the
first account from the settings file: **the first password in that file is valid again**. Page and guide say so, and to put
a new one there first.

What it cannot reach, and the pages say so: backups, wherever they are; the settings file and the logs of the server; what is
stored on the devices and on the file servers. Deleted rows are not overwritten on the disk.

A legal hold protects an organisation from being erased by the people in it. It does not stop this switch, which belongs to
whoever owns the machine. The dialog says so while a hold is in force.

## Not done

- No message to a second person who could stop it: that is a second key to the platform.
- No e-mail: NeroNet sends none. The web address is told only when the erasure begins, because it may be what others act on.
- No refusal to turn it on while nobody receives alerts. It is said instead.
