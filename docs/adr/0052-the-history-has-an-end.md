# ADR 0052: The history has an end, and says so

- Status: Accepted
- Date: 2026-12-23

## Context

NeroNet is for people who value their privacy (ADR 0049). The audit trail kept who signed in,
from which address and what they changed, for good: each entry is chained to the one before, so
none could go without the rest failing its check. Ended sessions, used invitations with an
e-mail address and expired codes also stayed. The web server wrote the address of every visitor
on every line of a log that nothing limited. No page said any of this.

## Decision

1. **The oldest part of the chain can go.** Whoever runs the server chooses 30 days, 90 days,
   a year or no end. What is past the term is verified, removed, and the hash of the last
   removed entry is signed with the checkpoint key. The check starts from there. A beginning
   that is missing without that signature is tampering, as before. The newest entry never
   goes, so an empty trail with a signed start is reported as cut off, and what is written
   after it leaves a gap that stays. An entry below the start is reported too. A range that
   was removed is said to be removed, not valid.
2. **Evidence stays.** If the part to remove does not verify, nothing is removed. The same
   holds while any organisation is under a legal hold, because the chain is one for all. A
   hold set while entries are being removed stops the rest.
3. **An update deletes nothing.** A new server starts with 90 days. One that already has
   entries keeps them until its owner chooses, and a shorter term is confirmed first.
4. **Addresses are optional.** They help to recognise an intruder, so they are on. Turned off,
   new entries and sessions hold none, and those of the open sessions are erased. An entry is
   covered by its hash, so the addresses already in the trail go with their entries.
5. **What expired goes by itself**: sessions and their tokens a day after their end,
   invitations and answered requests after 90 days, reported positions after 30.
6. **The web server does not write who asked.** Its log has the time, the path without its
   query, the result and the size. Every service keeps three files of 10 MB.
7. **One page says all of it**, for everybody who can sign in, with what is out of its reach:
   backups, downloads, copies sent elsewhere.

## Consequences

- An old checkpoint kept outside the server can no longer be compared once its entry is gone.
- Whoever holds the checkpoint key and the database can shorten the history. They could already
  sign checkpoints.
- If the checkpoint key is lost after a shortening, the check fails with `START_UNVERIFIABLE`.
  The key belongs to the backup already.
- A restored backup brings back entries that had been removed; the next round removes them.
- nginx writes the client's address in its error log, which cannot be configured away. It is
  under the same size limit.
- Kubernetes and Podman have their own limits for logs; the Compose settings do not reach them.
