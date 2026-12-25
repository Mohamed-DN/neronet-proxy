# ADR 0080: Alerts of a file server without a node

Status: accepted. 25 December 2026. Builds on [ADR 0059](0059-alerts-of-the-storage-server.md) and
[ADR 0071](0071-file-spaces-on-request.md).

## Context

NeroFS says what is wrong with its disks and backups to the NeroNet node of its own computer. A file server that is reached
through the home network has no node, and nobody hears it. When such a computer goes dark, nothing is said either.

The program beside a file server (`nerofs-spaces`) already asks the control plane for its orders, with a token that an
administrator made.

## Decision

1. **That program brings the lists**, every minute and at each change: `PUT /api/spaces/provider/storage` with
   `{"spaces": true, "storage": [...]}`. `storage` is what a heartbeat carries, held to the same schema: codes, random ids and
   times, never a name of a file. NeroFS speaks the same protocol to it as to a node.
2. **A token speaks for its own file server only**, and what came with it ends in the same transaction as the token.
3. **`spaces: false`** is for a program that only brings alerts. Nobody can then ask for a space there.
4. **No way hides the other.** The same NeroFS may also be heard through a node. An alert is open while either says so, and
   told once when both say the same, down to the second it began. A device could otherwise send the id of that server
   with an empty list, or with the same problem beforehand, and so take the word from it.
5. **Two kinds of silence.** The program is heard and NeroFS is not, for five minutes: the storage server does not answer. The
   program itself is not heard for 15 minutes: nothing is heard from the file server. A stop that was announced has two hours in
   both. Only a file server that has sent a list counts, not one that is there for spaces only.
6. It is switched on with one command at the file server, not from here.

## Consequences

- Whoever steals the token can hide a broken disk of that one server, or raise false alarms, at most one in ten minutes. NeroFS
  goes on saying the truth in its own console and log. A new token ends it.
- Both ways need the file server to be on. Silence is all that tells of a computer that burned.

## Tried

The rules above on PostgreSQL, with requests in place of the program. Not yet with the real program and a real NeroFS.
