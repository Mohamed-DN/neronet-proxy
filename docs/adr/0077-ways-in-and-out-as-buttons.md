# ADR 0077: Ways in and out are buttons in the guide

- Status: accepted
- Date: 2026-12-25

## Context

Devices can send all their traffic out through the server (ADR 0032), and can come in from networks that block VPNs with
AmneziaWG or with WireGuard inside HTTPS (ADR 0036). All of it worked, and all of it needed settings in a file, more
Compose files and a location written by hand in a reverse proxy. Somebody who installed the server with the guide
(ADR 0054) could use none of it.

## Decision

1. **Two buttons, both off.** Leaving through the server gives others the address of the line, and a way in is a port more.
   The person decides on each.
2. **The server's record says that its own node is an exit.** A node tells its role when it enrols, and the console does
   not believe a later change that comes from the node. So the guide tells it on standard input, through
   `scripts/first-setup.js`, with the id that the node prints when it starts. The node still refuses to dial for anybody
   without its own flag, which the guide sets first.
3. **WireGuard inside HTTPS goes through the console's nginx.** The path is the installation's secret. nginx passes it to the
   tunnel, which can reach only the gateway. The path is not in the access log, the session cookie is not passed on, and
   the tunnel has no port on the machine. nginx starts without the tunnel too, and answers 502 there.
4. **AmneziaWG has UDP 51821.** This is the one thing for the router.
5. **The proof is somebody who came in.** The server cannot see itself from a network that blocks VPNs, and asking an
   outside service to try would tell it that somebody has a server here. The guide shows when a device last connected
   through each way, or that nobody has.
6. **A server that is only for the home has the first button alone.** It opens nothing to the Internet.
7. **What a person set up before stays.** A server taken over (ADR 0076) with a proxy of its own for the tunnel keeps it.

## Consequences

- When the exit is switched off, devices that use it have no Internet until they are added again. The guide says so
  next to the button.
- Switching the ways off forbids AmneziaWG for new devices. A device that was made for it stays in the list and does not
  connect. HTTPS stays allowed in the console, as it was from the beginning.
- `TestEngineTakeOver` switches all of it on and off on a real server in CI. The tunnel was tried by hand with the
  real client, through the console to the gateway. Neither way was tried from a network that blocks VPNs.
