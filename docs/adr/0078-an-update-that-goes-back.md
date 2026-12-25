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
   cookie or a WebSocket is looked at. No request, signal or port opens it. The guide writes `checked` when the old
   server can no longer start, and the next start of the backend is an open one. An open backend is so always a fresh
   process, and nothing in it has counted the time before.
3. **What is checked**: every migration is there; the numbers of people, blocked accounts, second factors, administrators,
   devices, held and quarantined devices, rules, services, keys and revocations, and the end of the audit trail, are what
   they were when the old backend had stopped; the secrets of every organisation open, and the network of its devices can
   be worked out, in a session that cannot write; the pages open through the server's own TLS; the backend is still the
   same process after a minute. The answers are numbers and codes. A failure or 45 minutes without the site mean going
   back, and the guide says which check it was.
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
9. **Never in a loop.** Only a person starts an update. The record keeps why the last one went back, as a code.

What is started is what the owner signed: the program is checked before it replaces the old one, and it names every image
by digest ([ADR 0054](0054-a-server-without-a-terminal.md), point 3).

## Consequences

- A fault that shows after the opening is not undone. That is the backup, by a person.
- An update needs room for a second copy of the data and takes the site away for some minutes, the time of the copy and a
  minute of watching.
- Devices that reach each other through a relay lose that way about a minute after the site: the relay may not go on
  longer with a list of admitted devices that nobody confirms. We do not raise that limit for an update.
- Deleting a volume does not overwrite the disk. The administrator's guide says so.
- A secret that the new version adds to `.env` stays there after going back, and the next try uses the same one.
- The tests cut the power around every command of a model engine, forward and on the way back, and let the engine start
  again alone. CI kills real Docker and rootless Podman at six steps, tries a version whose check fails, and updates twice
  so that both names are used.
