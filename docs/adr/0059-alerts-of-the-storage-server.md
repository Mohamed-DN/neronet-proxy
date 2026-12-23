# ADR 0059: Alerts of the storage server

- Status: Accepted
- Date: 2026-12-23

## Context

NeroFS knows when a disk fails or a backup is late, but it has no way to reach a person who is not looking. NeroNet has
one ([ADR 0056](0056-alerts-outside-the-console.md)), on the same computer. A second set of push keys and a second page
to turn alerts on would be one too many for a home.

## Decision

1. **NeroFS tells the node beside it, over a unix socket** ([protocol](../STORAGE_ALERTS.md)). The file rights say who
   may. There is no password to keep and no port to open. It is off until somebody names the socket.
2. **The whole list, not events.** Each message has everything that is wrong now. A lost one is repaired by the next, and
   an alert ends when its reason does, as in ADR 0056.
3. **Codes, not text.** The node and the control plane refuse anything that is not a short code or a random id. Names of
   files or people cannot travel by mistake, and the console has the words in the reader's language. It has general
   words for a code it does not know, so either side can be updated first.
4. **The node adds it to its heartbeat.** The control plane believes a device about the storage on that device only, and
   keeps the last list and no history.
5. **Silence is an alert too.** A server that repeats its list every minute and stops is not one that is well. After five
   minutes the administrators are told, but only while the device itself is heard: when the whole computer is off, that
   is what the alerts of devices are about. A server that stops on purpose says so first: one that is turned off is
   forgotten, and one that stops for its backup at night has two hours to come back. When a device comes back after an absence, the time starts anew.
6. **The answer is only "taken" or "not taken".** NeroFS learns nothing about the network, nor whether somebody was told.
7. **Notices are shown and never told.** A phone that rings for good news is soon ignored.

## Consequences

- Only the administrators of the network are told. Nobody can yet turn off one kind of alert.
- The control plane knows the health of the storage, not what is stored.
- A device that was taken over can raise false alarms, at most one in ten minutes. It names itself in the console, and
  blocking it ends them. The price: a second real problem of the same device can be told ten minutes late.
- A computer that is switched off raises no alert, unless others go through it.
- Tried with a real NeroFS in every run of the checks (`scripts/dev/test-nerofs-alerts.py`), not yet with its installed
  package and the rights of its service.
