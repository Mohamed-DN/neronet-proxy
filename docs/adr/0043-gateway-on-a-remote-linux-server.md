# ADR 0043: A profile gateway on a remote Linux server

Status: accepted. 25 November 2026.

## Context

A profile gateway (ADR 0029) has so far run as containers next to the console. Some organisations
need one in another country: devices on a censored network connect to a server that is not theirs
to rebuild, on a host that already has a TLS service on TCP 443, with no containers and no spare
inbound port. ADR 0036 gave the gateway VLESS + REALITY, which needs 443 to look like the web.

## Decision

1. **Report and listen are two settings.** `SOVEREIGN_VLESS_PORT` stays the public port the console
   writes into every VLESS link. `SOVEREIGN_VLESS_LISTEN` (`host:port`, host an IP address) moves the
   socket Xray binds, normally `127.0.0.1:8445`. Unset, the rendered Xray configuration is
   byte-identical to before (a golden test holds that). A bad host or port stops the node at start.
2. **PROXY protocol only on loopback.** `SOVEREIGN_VLESS_ACCEPT_PROXY=true` makes Xray read a PROXY
   header (`sockopt.acceptProxyProtocol`) so per-address limits see the client, not the router. Anyone
   who can reach the socket can write that header, so it is refused unless the listen address is
   loopback and was set explicitly. Without it, the other service and Xray see `127.0.0.1` as the
   client.
3. **Enrolment without the fleet token.** A remote server must never hold the fleet token. The node
   already took a single-use pre-auth key in `SOVEREIGN_ENROLMENT_KEY`; `SOVEREIGN_ENROLMENT_KEY_FILE`
   adds a file that must be mode 0600, is removed once the control plane accepts the registration and
   is never logged. The control plane is reached over TLS verified against `SOVEREIGN_CONTROL_PLANE_CA`;
   there is no flag that skips verification, and a test shows a server the pinned CA did not sign is
   never reached.
4. **A Debian package, `neronet-gateway`** (amd64, arm64). The node and the pinned Xray-core release
   (sha256 checked at build, against the digest on the release page) run as two units under two
   dedicated users, hardened (no capabilities, `ProtectSystem=strict`, restricted address families
   and system calls, memory, CPU and IO limits so the host's other services come first). Xray reads
   a private 0400 copy of its configuration that systemd stages for it as root before each start, and has
   no access to the node's state. A path unit restarts Xray
   when the node rewrites the file and stops it when the file disappears. Installing starts, enables
   and opens nothing; the scripts never touch another service, a firewall or a port. Purge, and only
   purge, removes state.
5. **Sharing 443 with an SNI router**, nginx `stream` with `ssl_preread`: the NeroNet name goes to
   Xray on loopback, every other name and every client without a name goes to the service that had
   443. Nothing is decrypted at the router, so it needs no certificate. `neronet-443-swap`
   (`plan`, `apply`, `rollback`, `status`) is generic: the operator gives the other service a loopback
   listener and writes the two commands that release and restore its public 443; the tool checks,
   swaps, probes the public address with both names and an unowned one, and rolls back by itself if a
   probe fails within the deadline. `apply` is a dry run unless `--yes`.

## Threat model

The remote host is a gateway: after Xray decrypts a device's connection, its traffic leaves toward
the mesh from this machine, so whoever has root there can read the device's traffic in clear and the
REALITY private key and the per-device SOCKS secrets in memory. It does not see the organisation's
other devices, the fleet token (never installed) or the mesh private keys of other nodes. Choose the
host accordingly; it is a place the organisation trusts with the traffic of profile devices, not more.
The router sees only the SNI of each connection.

## Measured

In one container with real Xray servers and clients and a real nginx (scripts/dev/test-remote-gateway.sh):
the existing service lost no request during the swap (113 round trips, 0 failed, longest silence
between two successes 227 ms; 443 had no listener for 26 ms); both services answer through 443
afterwards; a wrong name or an unknown uuid is refused and the unauthenticated answer is the cover
site's certificate; rollback restores the existing service in 58 to 270 ms over several runs; a swap whose probe fails undoes
itself and exits 2. The existing service's own restart is part of that figure: a service that reloads
without dropping connections does better, one that restarts slowly does worse.

## Slices after the first

- **Relay (slice 2, built).** The DERP relay is a third unit of the same package, off by default,
  under its own user, listening on loopback and reached through the same router under its own name
  (`RELAY_SNI` in `swap.conf`). Its certificate is issued for that name and must be trusted the way
  the nodes trust the console: nodes pinned to the control-plane CA use it for relays as well, so the
  relay's certificate is signed by that CA (a public one made every node reconnect in a loop on the
  first real install, 30 Nov 2026). certbot and the deploy hook apply only when the console has a
  public certificate. The console now refuses a relay URL that does not end in `/derp`, the only path
  the relay serves (registered without it, the nodes looped on a 404). The relay does not implement STUN, so UDP 3478 is not opened. Admission is the existing
  snapshot: the test shows an admitted key gets a home through 443, relays a packet to another, and a
  key outside the snapshot is refused. The console shows the relay with what the nodes measured: `GET /api/transports/relays` now
  carries `homed_nodes` (nodes holding a live session on it, from their heartbeat reports, zero once
  the reports are older than the TTL) and `last_home_report_at`; nothing polls the relay. Not done:
  a real HTTP-01 issue (the test uses a self-signed certificate) and a column in the admin screen.
- **Mesh exit (slice 3, built).** `SOVEREIGN_ENABLE_EXIT_BRIDGE=true` in `node.env` makes the node an
  exit per ADR 0032 with its existing userspace egress: no kernel forwarding, no NAT, no capability.
  Approval stays an administrator action in the console. The node unit additionally sets
  `IPAddressDeny=169.254.0.0/16 fe80::/10` (enforced only where the kernel has cgroup BPF; verified as
  set, not as effective, in the test VM). Tested with the real binary and real WireGuard
  clients: an authorised direct client leaves with the server's address, loopback and the metadata
  address are refused even for a client allowed the private ranges, a client outside the netmap and a
  mesh member that is no exit client get nothing, and nothing leaves after the node stops. The node
  binds UDP 51820 (the netmap's port) whenever the data plane is on; the package opens no firewall
  port. UDP-blocked networks still reach the gateway over 443 (VLESS) only for traffic to the mesh;
  carrying exit traffic over VLESS is not part of this slice.
- **Offsite backups (slice 4).** The server as an append-only target for the installation's encrypted
  restic backups: an account that can add and cannot read or delete (restic `rest-server
  --append-only`, or an SFTP account restricted by `command=`), a quota, and these to agree first:
  who holds the restic repository key (never this host), the retention that the owner applies from
  elsewhere because this host cannot prune, and what the host operator may see (ciphertext and sizes).
  Not built.

## Consequences

The owner of the other service changes one thing on that host (a loopback listener) and writes two
commands; everything else is ours and reversible with `neronet-443-swap rollback`.
