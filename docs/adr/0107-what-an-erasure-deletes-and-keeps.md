# ADR 0107: What an erasure deletes, and what it keeps

Status: accepted. 1 January 2027. Builds on [ADR 0081](0081-the-switch-of-the-platform.md) and
[Destruction governance](../destruction-governance.md).

## Context

NeroNet erases in three ways: one organisation, all data of the network, and the whole server (the dead man's switch of the platform
and its emergency button). The first two need two administrators and run while the server goes on. They answer the same question,
what goes and what stays, for about a hundred tables, and every new table asks it again.

## Decision

1. **One list** ([`erasureTables.js`](../../console/backend/services/erasureTables.js)) names every table, with its answer for the
   erasure of the server and for the one of the network. A table in no list fails a test. In an erasure of the network a table is
   emptied unless the list says why it stays. Another test fills every table and looks at every row that is left.
2. **One code.** The erasure of the network empties each organisation with the same function as the erasure of one.
3. **All or nothing.** The rows, the entry in the log and the word "completed" are in one transaction. A power cut in the middle
   leaves everything as it was, and the request open.
4. **What stays after all data of the network are erased**

| Stays | Why |
|---|---|
| Platform administrators with password, second factor, passkeys and their own switch | somebody has to run the server; their sessions, keys, links and the tie to NeroID go |
| The log, its checkpoints, its time limit and where it is sent | it says who erased, and it names people |
| Refused device keys and revoked tokens from before | what was refused must not come back in |
| Requests for an erasure that was carried out, without their reasons | who asked and who approved |
| What keeps hidden groups out of the log | the log would tell of them |
| A warrant canary, where somebody put one into the database | its end would say something. The console has no page to publish one, so the page does not name it |

5. **Of one organisation stays** that it was erased, when and by whom; its name only in the log. Its people go with it. Who belongs to
   another organisation goes on there, and platform administrators move to one that is left. `org-default` starts again, empty,
   because a server needs it.
6. **A second factor goes along.** It is sealed with the key of the person's organisation. Whoever moves to another one takes it with
   them, sealed anew, whatever the reason for the move.
7. **It refuses first** where it could not keep its word, and says what to do:

| Code (409) | Reason |
|---|---|
| `survival_mode_on`, `survival_mode_ending` | the servers that stand in hold copies: it is switched off first, and the judge has confirmed it |
| `administrator_without_password` | that administrator signs in only with NeroID, whose tie goes: they set a password first |
| `erasure_busy` | others were writing all the time: nothing was erased |

8. **The page says both**, what goes and what stays, before the request, before the approval, and afterwards.
9. A legal hold and the two administrators stay as they were.

## What it cannot do

- Backups made before keep the data until they expire, and so do the addresses the log was sent to.
- The secrets in the server's configuration stay as they are. Its registration token (`SOVEREIGN_REGISTRATION_TOKEN`) still lets a
  device in: the page names it, and it is changed there where others may know it.
- The files in spaces stay on the file servers, which NeroNet does not empty: nobody here can open or close those spaces any more. Delete
  them there.
- Everybody is signed out, whoever approves too.
- Devices of the erased network lose their access. What a program elsewhere was given before is not called back.
