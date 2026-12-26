# ADR 0078: An update that goes back by itself

- Status: Accepted
- Date: 2026-12-26

## Context

An update made a backup, replaced the files, recreated the containers in place and migrated the only database there was
([ADR 0054](0054-a-server-without-a-terminal.md)). When the new version did not start, the server stayed off until a
person restored the backup. People who never open a terminal cannot be asked to do that, and at home the power can go in
the middle.

## Decision

1. **The new version runs on a copy.** As in a takeover ([ADR 0076](0076-taking-over-a-server-started-by-hand.md)) the
   old data is only read, and the old server is what starts with the machine until the last step. Going back is starting
   it again. Nothing is copied back, so there is no half-restored state.
2. **The new version is closed until it has been checked.** The guide writes a file `closed` into the copy. A backend
   that finds it does not load the server at all: it migrates the copy and answers 503 to everything, before a body, a
   cookie or a WebSocket is looked at. It answers so while it migrates, however long that takes. No request, signal or
   port opens it. The guide writes `checked` when the old server can no longer start, and the next start of the backend is
   an open one. An open backend is so always a fresh process, and nothing in it has counted the time before.
3. **What is checked**: every migration is there; the numbers of people, blocked accounts, second factors, administrators,
   devices, held and quarantined devices, rules, services, keys and revocations, and the end of the audit trail, are what
   they were when the old backend had stopped; the secrets of every organisation open, and the network of its devices can
   be worked out, in a session that cannot write; after that, the server prepares the copy as an open start does and
   answers one question to the check alone; the pages open through the server's own TLS; the backend is still the same
   process after a minute. The answers are numbers and codes. A failure or 45 minutes without the site mean going back,
   and the guide says which check it was.
4. **Two names in turn.** The two versions are two Compose projects, `neronet-server` and `neronet-server-2`. In one
   project the containers are replaced one by one, and a cut in that half minute leaves a mixture that nothing starts.
   The gateway's identity, the keys of the door, the certificates and the backups are never copied: both projects name the
   same volumes, and what runs before the opening may only read them.
5. **One server starts with the machine at every moment.** With Docker, whose restart policies are set container by
   container, the old backend is the first that no longer starts and the new one the last that does. In between, for some
   commands, none does, and the guide goes on when it is opened. The guide looks whether anything had started the old
   server meanwhile, with the engine for example. Then somebody may have changed something there, and it goes back. With
   Podman it is one unit file that is replaced.
6. **Devices go on.** The old gateway carries them until the new version is open. It is the server's normal absence for
   them, and a 503 is not a refusal: no device drops its credential or enrols again.
7. **Access can be closed meanwhile.** Nobody can remove a device while the site is away, so the guide has a button that
   stops the gateway, the door and the tunnel at once. It stays closed, also after a cut, until somebody opens it there.
8. **The old data has an end.** The old containers go as soon as the new version is open. The old volumes go when its
   first backup was made and read back. If there is none, a container that does nothing else empties them after seven days:
   they hold what people delete from now on, and they are not encrypted.
9. **The file `closed` decides which data counts.** The open start takes it away for good before it does anything that
   somebody could notice: before it listens, and before anything that works by itself. If it cannot, it ends. While the
   file is there the new version has not acted, and the guide goes back also after the check. Once it is gone the guide
   never goes back by itself, whatever the containers look like, and a start of the old server by hand changes nothing about
   that. Before it goes back it stops the new backend and looks once more. Data that is not known to be the copy is
   neither used nor deleted. If both have been used, nothing is deleted for seven days, the guide says so, and an update
   in that time asks first. An update that did not open to the
   end can be finished by the same program or a newer one, and an older program leaves it alone.
10. **One guide at a time.** The program holds a lock on its folder as long as it runs. A second start leads to the page
    of the first. Without it, the second would take the running update of the first for one that was cut, and undo it.
11. **Only data that this program can copy.** A volume with a driver or a place of its own, or a folder of the machine
    where the server keeps its data, is refused before anything is stopped, here and in a takeover. Two names could mean
    one folder there, and the copy begins by emptying its target.
12. **The old server first, the copies after.** Going back starts the old server before it deletes anything: a copy that is
    still being written, by a container that outlived the command, is no reason to stay without a server. That container is
    ended first. The one thing before it is one try, of a minute at most, to delete the copies: they can have filled the
    disk, and PostgreSQL does not start on a full one. A copy that cannot be deleted yet is remembered, and deleted when the
    guide is opened again. The guide looks for longer than a stop may take whether what it started stays on, because an
    engine carries out a stop also when the command that asked for it was ended. A backend that does not come up any more is
    said on the page and holds nothing up: the next version can repair it. The same holds for a takeover.
13. **The owner can give up a version that opened.** What was done in it is then missing, and the page says so beside the
    button. Whoever was removed since gets in again, so it says that too, with the way to prevent it: close all access,
    remove them once more, open it. It is kept for seven days, like the old data. The button asks once more, and changes
    nothing when the old data is gone, the disk is too full or the old database does not start. That database learns first
    that time has passed, as after a restore: the counters of the rules go ahead of every number that the devices have from
    the version given up, and the deletion of an account or a dead man's switch, which may have been called off there,
    waits for another week. The check starts beforehand what the open start starts, as far as nobody outside could notice,
    so that all this is rare.
14. **A server that does not come up can be updated.** The next version can be what repairs it. The backup needs only the
    database, and going back does not wait for a backend that did not work before.
15. **Never in a loop.** Only a person starts an update. The record keeps why the last one went back, as a code.

What is started is what the owner signed: the program is checked before it replaces the old one, and it names every image
by digest ([ADR 0054](0054-a-server-without-a-terminal.md), point 3).

## Consequences

- A fault that shows after the opening is not undone by itself. A newer version of the program repairs it, after a backup,
  or the owner goes back and loses what was done since.
- The guide has no way to look into data that it keeps for seven days. It needs the terminal.
- An update needs room for a second copy of the data and takes the site away for some minutes, the time of the copy and a
  minute of watching.
- Devices that reach each other through a relay lose that way about a minute after the site: the relay may not go on
  longer with a list of admitted devices that nobody confirms. We do not raise that limit for an update.
- Deleting a volume does not overwrite the disk. The administrator's guide says so.
- A secret that the new version adds to `.env` stays there after going back, and the next try uses the same one.
- The tests cut the power around every command of a model engine, forward and on the way back, and let the engine start
  again alone. CI kills real Docker and rootless Podman at six steps, tries a version whose check fails, and updates twice
  so that both names are used.
