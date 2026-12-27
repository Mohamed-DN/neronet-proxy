# Backup and restore

The optional `backup` profile takes an encrypted restic backup every six hours.
A complete set holds a custom PostgreSQL dump, its canonical SHA-256 manifest,
and backend files (federation identity and audit checkpoint signing key). Each
dump is actually restored in private temporary PostgreSQL before acceptance.
Reserve space for a dump and restored database in the `backup_work` volume.

Use Git Bash on Windows or a POSIX shell on Linux, the deployment's existing
`.env`, and an explicit project name. An older `.env` needs the restic password:

```sh
sh scripts/dev/gen-env.sh --append-missing
export COMPOSE_PROJECT_NAME=neronet-production
sh scripts/dev/stack.sh backup
podman compose --profile backup exec -T backup neronet-backup status
podman compose --profile backup exec -T backup neronet-backup sets
sh scripts/ops/restore.sh --verify --repo primary --set latest
```

Then write `NERONET_BACKUP=on` in `.env`. Only with it does `stack.sh up` start the backup too, and so does
[the unit that starts the stack after a reboot](../../scripts/ops/HEALTH.md#start-the-stack-again-after-a-reboot):
rootless Podman starts nothing by itself. With Docker the service also comes back with the machine.

An attempt also fails when a key file that the server has already used, `control_plane_x25519.key` or
`audit_checkpoint_ed25519.pem`, is missing from its data or empty: a restore would bring back another server. The log names the file.

A failed attempt is repeated every 15 minutes. Of failed attempts only the newest complete set is kept, so they do not
fill the disk; the copies made before stay as they are until a new one succeeds. `sets` shows it as `FAILED`, or as
`UNCHECKED` where a power cut came before the check. `latest` passes over both, and the second repository gets nothing from a cycle that failed.

`--verify` restores into a separate temporary database, compares all public tables,
schema and sequences with the snapshot manifest, and compares saved backend key
files with current files. It leaves the live database intact. Different current
key files fail verification and require investigation. For live recovery, stop
writers and select a complete set. `--replace` replaces that project's database
and backend data; scripts refuse the protected project `neronet`.

```sh
podman compose --profile backup stop backend backup
sh scripts/ops/restore.sh --repo secondary --set YOUR_SET --replace
podman compose start backend
podman compose restart frontend
```

With `NERONET_RESTART=always` a stopped backend starts again with the engine, in the middle of a restore too: use
`rm --stop --force backend backup` instead of `stop`, and `up -d backend` instead of `start`.

From the moment the restore replaces something until its last step the server stays **closed**, also when the power goes in
the middle and everything starts again with the machine: the backend then answers 503, does not touch the database and says in
its log that a restore was not finished, and no backup is taken. Stop `backend` and `backup` again and repeat the restore
with `--replace`; the server opens at the next start of the backend.

A live restore also moves the version counters in `mesh_epochs` ahead, so that no node mistakes the restored
rules for a version it already holds.

It also gives every armed dead man's switch its whole time again, a day at least, and prints them: nobody could check in
meanwhile, and an overdue one would erase the restored server a minute after it starts. The web address that the switch of
the platform tells is taken off, since this may be a copy beside the real server: set the switch again if it should stay. It prints the accounts with a
date for their deletion too. These are left as they are, and one whose date has passed is deleted at the start.

And it ends every [API key](admin-guide.md#api-keys), every [passkey](admin-guide.md#passkeys), every open invitation, every pass for a visitor and every
[pre-auth key](admin-guide.md#enrolling-a-node) that still works: one that was used or ended after the backup was made would
work again. Make new ones in the console. Everybody signs in to the console again with the password. The key in the server's own configuration
(`SOVEREIGN_BOOTSTRAP_PREAUTH_KEY`), the devices and the apps go on. Moving a server to another machine does the same, because
nobody can tell how old the backup is. A snapshot of the whole machine that you put back does none of this:
look at the lists of keys and passes and at the invitations yourself then, and end what should not be there.

> **Whatever was closed after the backup is open again.** People blocked or removed since then come back in, and so do
> removed devices and the old tokens of file servers. The restore prints the time of the last thing the
> backup knows, and the file servers with the age of their tokens. Before you let anybody back in, go through what was
> blocked, removed or replaced after that time and do it again. A file server whose token was replaced since then has to be connected
> again. A file server also has spaces that were made after the backup: within a few minutes the page Services lists the ones that are
> open there and unknown here, with the command that closes each. `sudo nerofs space list` on the file server shows all.

The time of the switch is given back also to a server that was **switched off for longer than its dead man's switch allows**. If you do not want it
erased, start the database alone and settle it before the backend:

```sh
podman compose up -d --wait postgres
COMPOSE_PROJECT_NAME=YOUR_STACK sh scripts/ops/restore.sh --settle
podman compose up -d
```

On failure the server stays closed. Leave writers stopped, check the error, repository, set and deployment
secrets, and retry a known good set. Schema/data must match before writers restart.
Online PostgreSQL dumps are transactionally consistent; backend files are a separate
snapshot. Freeze writers and key rotation for a coordinated recovery point. Cluster
roles/grants, application schemas other than public, and node identity volumes are
outside this backup. Recover node identities on their respective nodes. The exception is the
gateway for phones of `docker-compose.gateway.yml`: its identity is in the backup, and
`neronet-backup restore-gateway` puts it back. A server installed with `neronet-server` does this by itself.

Keep `.env` in a separate access-controlled recovery store. Restic does not copy it.
Preserve restic/secondary passwords, PostgreSQL credentials, JWT/refresh secrets,
`SOVEREIGN_AUDIT_HMAC_SECRET`, `SOVEREIGN_SHRED_KEK_SECRET` and any previous KEK,
enrolment credentials, TLS keys and CA. Without the KEK, sealed secrets cannot be
opened; without audit HMAC/checkpoint keys, the ledger cannot be fully verified.
Losing the restic password makes the repository unreadable.

`backup_repo` is on this host. Configure a genuinely separate destination with
`NERONET_BACKUP_SECONDARY` (restic S3, SFTP or HTTPS REST URL) and its credentials.
S3 example: `s3:https://storage.example/bucket/neronet` with `AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY`, `AWS_DEFAULT_REGION`. For SFTP, mount a private key and
pinned known_hosts into `/home/neronet/.ssh` through a deployment compose override.
Recreate `backup` after environment changes. A failed copy fails the cycle and
health check; repository IDs must differ. An empty secondary is local-only.
`/secondary` or another local volume does not protect against host/disk loss.

Defaults: interval 6h; last 4, daily 7, weekly 4, monthly 6 snapshots per component;
primary integrity check reads 5% of packs. Configure `NERONET_BACKUP_INTERVAL`,
`NERONET_BACKUP_KEEP_*`, `NERONET_BACKUP_CHECK_SUBSET`. Retention prunes; set
`NERONET_BACKUP_SECONDARY_PRUNE=false` if another operator manages it. After
crypto-shredding, old backups remain readable while old KEK and restic password
exist. Backup expiry and KEK retirement are separate operations.

Run the destructive acceptance drill only on a new disposable stack with its own
generated `.env`:

```sh
export COMPOSE_PROJECT_NAME=neronet-backup-drill NERONET_PORT_OFFSET=400
export NERONET_NODE_SERVICES='relay-de client-it'
sh scripts/dev/stack.sh up
sh scripts/dev/stack.sh nodes relay-de client-it
sh scripts/dev/smoke.sh 2 180
sh scripts/ops/backup-drill.sh --destroy-test-data --secondary-test
NERONET_FLEET_FILE=docker/backup/docker-compose.test.yml sh scripts/dev/stack.sh down -v
```

The drill checks project labels and the exact backend volume, verifies local and
controlled REST copies, drops only its test database and erases its backend data,
then restores from REST. It requires the full pre/post manifest to match before
writers restart, opens a sealed secret, verifies audit HMAC/checkpoints, measures
TCP through two real netstack nodes, and requires zero new re-enrolments. The REST
server is on this host: this tests the remote backend, not an offsite deployment
or host-loss recovery. Test the actual offsite destination and recovery secrets
separately. The recovery-proof API requires a distinct target DB with quiescent
matching contents; its certificate alone does not prove a backup/offsite restore
occurred. This drill does not certify erasure of older backups after shredding.
