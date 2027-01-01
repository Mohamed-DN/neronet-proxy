# NeroNet health check

`neronet-health.sh` runs every 5 minutes and logs one line per check:

```
2026-11-11T16:20:00Z OK console
2026-11-11T16:20:00Z FAIL gateway not running
```

Checks: console `/api/health` (status, database, valkey), project containers
(running, none unhealthy), gateway running, the inside of PostgreSQL (below), UDP 51820 published, optional public
`/api/health` HTTP 200 and TLS certificate valid for more than 14 days (only when
`NERONET_PUBLIC_URL` is set), disk free on `/` above 10%, memory available above 5%,
UDP queues large enough for fast transfers (`udp-queues.sh`).
Exit code 0 when all checks pass, 1 otherwise. No secrets or env values are printed.

## What is asked of the database

`database-health.sql` only reads and names no person, table or query. The check fails on: damaged
pages that were read since the last clean start, cleaning that is far behind, a transaction open for more than
an hour, sessions that wait for a lock for more than 5 minutes, connections nearly used up, a log of
changes more than three times its planned size, and an archive that fails, where one is set.

Damaged pages are seen only when `SHOW data_checksums` says `on`. A database made by PostgreSQL 18 has
them; one carried over from an older version may not, and then the check is silent about damage.
PostgreSQL forgets the count after a power cut and finds the damage again when the page is read again.
Once counted, the check stays red: after the repair, and only then, set the count back in the repaired
database with `SELECT pg_stat_reset();`. Damage in a table that all databases share (`datid` 0 in
`pg_stat_database`) is not set back by that: after the repair run `CHECKPOINT;`, then stop PostgreSQL once
with `pg_ctl stop -m immediate`, which makes it drop its statistics.

## Install

1. Adjust the checkout path in `neronet-health.service` (`ExecStart`) if the repository is not at `~/neronet`.
2. Optional overrides go in `~/.config/neronet/health.env`, for example:
   ```
   COMPOSE_PROJECT_NAME=neronet-gw
   NERONET_GATEWAY_PORT=51821   # only if .env sets another port than 51820
   NERONET_PUBLIC_URL=https://example.org
   NERONET_DNS_NAMES="example.org gw.example.org"
   NERONET_PUBLIC_CONNECT_TO=10.0.0.5
   ```
   `NERONET_PUBLIC_CONNECT_TO` sends the public HTTP and TLS checks to that address (the
   LAN reverse proxy) while keeping the public name for Host and SNI. Use it when the
   router does not loop traffic for its own public address back inside (no hairpin NAT):
   without it both checks fail from inside although the site works from outside. The
   `public-dns` check still covers the part this skips, the record pointing at the line.
   `NERONET_DNS_NAMES` turns on the `public-dns` check: each name's A record (asked of
   Cloudflare's DNS-over-HTTPS) must equal this line's public IPv4 (asked of two sources
   that must agree). On a home line the address can change after a power cut or a router
   restart; everything then looks healthy from inside while nobody outside can connect.
   Keep the records current with `scripts/ops/cloudflare-ddns/install.sh` (a timer that
   looks every minute and updates them); this check tells you when that is not happening.
3. Copy the units and enable the timer:
   ```
   mkdir -p ~/.config/systemd/user
   cp scripts/ops/neronet-health.service scripts/ops/neronet-health.timer ~/.config/systemd/user/
   systemctl --user daemon-reload
   systemctl --user enable --now neronet-health.timer
   ```
4. Keep the timer running without an active login session:
   `sudo loginctl enable-linger "$USER"`.

## Start the stack again after a reboot

Rootless Podman does not restart `unless-stopped` containers at boot, so a host that
reboots keeps the console down until `stack.sh up` runs. `neronet-stack.service` runs it
at boot (linger must be on, step 4 above):

```
mkdir -p ~/.config/neronet
# Exports the stack needs on this host, if any (sourced by the unit):
echo 'export NERONET_EXTRA_COMPOSE_FILE="docker-compose.gateway.yml"' > ~/.config/neronet/stack.env.sh
cp scripts/ops/neronet-stack.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable neronet-stack.service
```

`journalctl --user -u neronet-stack` shows the boot run.

## Read the results

```
journalctl --user -u neronet-health
systemctl --user list-timers neronet-health.timer
```

A run with a failing check exits 1, so the service shows as failed in `systemctl --user --failed`.

## Test

`sh scripts/ops/test-neronet-health.sh` runs the script against stubbed `curl`, `podman`,
`openssl` and `df` (no containers or network needed).
