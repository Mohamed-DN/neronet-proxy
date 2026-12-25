# ADR 0054: A server without a terminal

- Status: Accepted
- Date: 2026-12-23

## Context

A NeroNet server took a clone of the repository, a script that wrote secrets, Compose
commands with three files, and an API call to name the gateway for phones. NeroNet is for
people who value their privacy ([ADR 0049](0049-for-people-who-value-their-privacy.md)), and
most of them have never opened a terminal. Backup and update were commands too. A backup
stayed on the machine it was meant to survive.

## Decision

`neronet-server` is one program for Windows, macOS and Linux. Opened, it shows a guide in the
browser, in English or Italian: where the network is used from, the account, and it does the
rest. Opened again later, it offers a backup, the recovery sheet and updates.

1. **Containers stay.** The program carries the same Compose files the tests start and adds
   one more with finished images. Docker is the one thing to install first; the guide says
   when it is missing. A second way to run the server would be a second thing to test.
2. **Its own project.** Everything is under `neronet-server` in the engine, so a server
   somebody started from the repository, usually `neronet`, is never touched. The name is one
   for the whole machine, so before it installs or restores the program asks the engine what
   is there: a server that belongs to another folder, or data whose folder is gone, stops it.
3. **Images by digest.** The release build writes the digests into the program. The owner's
   signature on the program covers them; a tag that moves changes nothing. The database and the
   cache come from their makers and are named by digest in the Compose file, which the program
   carries.
4. **Two ways, and nothing between them.** "From anywhere" has a public name and a
   certificate from Let's Encrypt, whose terms the person accepts in the guide. "Only at
   home" listens on one address of the home network, with a certificate authority made on
   that machine. Nothing is opened to the Internet without the first choice.
5. **The guide has a key.** It listens on this machine only, on a port chosen at the start.
   The key is in the part of the address that browsers do not send, and every request has to
   carry it, so another page or another user of the machine gets nothing. For a machine
   without a screen the person can open the guide to the network: TLS, with a certificate
   whose fingerprint the program prints.
6. **The password goes to the server and nowhere else.** It travels on standard input to
   `scripts/first-setup.js` in the backend. It is in no file, environment or process list.
   That script sets the first account only until somebody has signed in.
7. **A failure keeps what is there.** Secrets and certificate authority are made once. "Try
   again" goes on with them.
8. **A backup leaves the machine as one file**, encrypted as before. The recovery sheet, all
   the secrets as text, opens it. The two are saved apart, and the guide says so.
9. **A move is a restore.** On a new machine the guide takes the file and the sheet, checks
   the data against the manifest of the backup, and starts. The backup now holds the identity
   of the gateway for phones, so phones keep their profiles when the name stays the same.
10. **An update begins with a backup.** Without one, nothing changes. The new version runs on a copy
    and takes over only after its checks ([ADR 0078](0078-an-update-that-goes-back.md)). The program looks for a
    new version only when asked, because the question tells the download page that somebody
    has a server here. It installs only what the owner signed (`pkg/release`).

## Consequences

- Database migrations go one way. Until the new version is open the way back is the untouched data
  of the old one, and the program takes it by itself. Afterwards it is the backup made just before.
- The person still has to buy or make a name and open three ports in the router. The guide
  names them; it cannot do it for them.
- At home the browser warns about the certificate. Each update renews it from a year before
  its end; it lasts 825 days.
- Whoever has the recovery sheet and a backup has the server. The sheet cannot have a
  password of its own without becoming one more thing to lose.
- `server-setup` in CI installs, updates, backs up and moves a real server, and installs one
  with a public name against a test authority. Windows and macOS build in CI, and nobody has
  run the program there yet.
- Going out to the Internet through the server and the ways in for strict networks are buttons too
  ([ADR 0077](0077-ways-in-and-out-as-buttons.md)).
- Podman is used when Docker is missing. It starts nothing with the machine by itself, so there the guide adds a systemd
  unit ([ADR 0076](0076-taking-over-a-server-started-by-hand.md)).
