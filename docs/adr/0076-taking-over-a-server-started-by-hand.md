# ADR 0076: Taking over a server that was started by hand

- Status: Accepted
- Date: 2026-12-25

## Context

The home network, web pages over https, waking computers, updates and backups are buttons in the guide of
`neronet-server` ([ADR 0054](0054-a-server-without-a-terminal.md)). Somebody who started the server from the repository
before has to write settings into files for each of them, and could come to the guide only through a backup, a recovery
sheet that such a server does not have, and a second machine.

People have servers at home, where the power goes. A change of this kind must not be a moment in which that ends badly.

## Decision

1. **The new server is a copy.** The guide stops the old server, copies its volumes, compares every byte and starts the
   new one on the copies. The old containers and volumes are mounted read-only once and never written to. The way back is
   to start them again, and it stays after the takeover: the guide removes nothing of the old server.
2. **One server starts with the machine at every moment, and it is a whole one.** Until the last step that is the old one.
   - Docker starts containers by their restart policy. "unless-stopped" leaves out what was stopped on purpose, so the old
     ones get "always" before they are stopped, and the new ones get "no". The last step takes the first away and gives the
     new ones "always". They keep it: when the engine alone dies, Docker stops the containers that went on running and
     counts them as stopped on purpose, so "unless-stopped" would leave the server off (seen with Docker 29 in CI). Between those two commands nothing starts by itself: both starting would be worse. The
     guide, opened again, finishes the step.
   - Podman starts nothing by itself. One systemd unit starts the containers of one project, and the last step replaces
     that one file. Units that start containers and name the project or the folder of the old server are
     switched off, and switched on again when the old server comes back. The guide goes on showing their names.
3. **Whatever fails gives the old server back**, with the restart policies and units it had. The same happens when the
   program is closed. After a cut the guide does it as soon as it is opened.
   Nothing that people did is lost on that way: until the old server cannot start any more, the new one is on trial. It
   answers its own gateway, which has to be seen working, tells everybody else to try again in a few minutes, and by
   itself does no more than end access whose time is over. The word `trial` in the file `closed` of its data says so (the file of ADR 0078), and `checked`
   opens it, without a new start. From then on a fault does not go back: the guide, opened again, goes on. A cut between
   the last step and the opening leaves the gateway working and the site closed until the guide is opened.
4. **The containers say how the server was started.** Settings can come from `.env`, the shell or a script, so they are
   read from the environment and the ports of the running containers, through the same Compose files that passed them in.
   Every way in stays: the ports, the proxy in front, AmneziaWG, the tunnel for strict networks. Compose files of the
   person's own go along.
5. **It looks before it stops anything.** The new containers are made but not started, and compared with the old ones:
   services, published ports, mounted folders. The database must not be newer than the program, and the disk needs room.
   What the guide cannot keep, it names, and changes nothing. That includes data in a volume with a place of its own or in
   a folder of the machine (point 11 of [ADR 0078](0078-an-update-that-goes-back.md)).
6. **Certificates and keys are not copied.** The new server reads them where they are, so whoever renews them goes on
   doing it there, and there is no second copy of a key.

## Consequences

- The site is away while the data is copied. The disk needs room for a second copy of it.
- The old folder has to stay, for its certificates. The guide says so.
- A server with the relays or the simulated nodes of the repository, with VLESS, or with a certificate of its own on the
  WebSocket tunnel is not taken over: no release has those images, or somebody else renews that certificate.
- With Podman the guide needs systemd, and `podman-restart.service` must be off, because it would start both servers.
- Going back after the takeover is by hand: stop the new server, start the old one. What happened in between stays in the
  new one.
- A test cuts the power before and after every single command of a takeover on a model of a machine. CI kills the engine
  of a real server while the data is copied, while the new server starts and at the last step, with Docker and with
  rootless Podman. Nobody has taken over a server that people use yet.
