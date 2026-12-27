#!/bin/sh
# scripts/ops/restore.sh against a real PostgreSQL and a real repository, with the power cut before each step that changes
# something: until the last one the server stays closed, and the restore can be repeated.
set -eu
command=${NERONET_BACKUP_COMMAND:-/usr/local/bin/neronet-backup}
scripts=${NERONET_SCRIPTS:-/scripts}
work=$(mktemp -d /work/restore-test.XXXXXX)
cleanup() {
  pg_ctl -D "$work/pg" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT INT TERM
fail() {
  echo "FAIL: $1" >&2
  [ ! -f "$work/log" ] || cat "$work/log" >&2
  exit 1
}

initdb -D "$work/pg" -U neronet --auth=trust --no-locale -E UTF8 >/dev/null
pg_ctl -D "$work/pg" -l "$work/pg.log" -o "-k $work -p 5547 -c listen_addresses=''" -w start >/dev/null
export PGHOST="$work" PGPORT=5547 PGDATABASE=live PGUSER=neronet
psql -X -q -d postgres -c 'CREATE DATABASE live'
sql() { psql -X -q -At -v ON_ERROR_STOP=1 -c "$1"; }
sql "CREATE TABLE users (id text, username text, scheduled_deletion_at timestamptz);
  CREATE TABLE nodes (id text); INSERT INTO nodes VALUES ('of the backup');
  CREATE TABLE mesh_epochs (name text, epoch bigint); INSERT INTO mesh_epochs VALUES ('acl', 7);
  CREATE TABLE dead_man_switch (user_id text, status text, switch_tier text, next_deadline_at timestamptz,
    heartbeat_interval_seconds int, updated_at timestamptz, webhook_url text);
  CREATE TABLE audit_events (created_at timestamptz);
  CREATE TABLE node_credentials (id text); CREATE TABLE audit_checkpoints (id text);
  CREATE TABLE preauth_keys (id text, revoked_at timestamptz, expires_at timestamptz, max_uses int, used_count int);
  CREATE TABLE passkeys (id text); INSERT INTO passkeys VALUES ('removed since')"

mkdir "$work/data" "$work/bin" "$work/cache"
echo 'key of the backup' >"$work/data/control_plane_x25519.key"
# As in a set made while a new server was on trial.
echo trial >"$work/data/closed"
export RESTIC_PASSWORD=only-for-this-test RESTIC_CACHE_DIR="$work/cache"
export NERONET_BACKUP_PRIMARY="$work/repo" NERONET_BACKUP_SOURCE="$work/data" NERONET_BACKUP_GATEWAY="$work/none"
export NERONET_BACKUP_SECONDARY='' NERONET_BACKUP_STATE="$work/state"

# In front of the real tools: the power goes, for the whole restore, at the one whose words $work/cut holds.
for name in psql pg_restore restic find rm; do
  cat >"$work/bin/$name" <<TOOL
#!/bin/sh
cut=\$(cat "$work/cut" 2>/dev/null || true)
case "$name \$*" in *"\${cut:-no cut}"*) kill -KILL 0 ;; esac
exec "$(command -v "$name")" "\$@"
TOOL
done
# The engine: a service is always there, and what Compose would run in a container runs here.
cat >"$work/bin/engine" <<ENGINE
#!/bin/sh
case "\$*" in
  *" ps --status running "*) exit 0 ;;
  *" ps -q "* | inspect*) echo drill; exit 0 ;;
esac
while [ "\${1:?}" != --no-deps ]; do shift; done
# Whether the image is new enough: it is.
[ "\$2" != --entrypoint ] || exit 0
shift 2
PATH="$work/bin:\$PATH" exec "$command" "\$@"
ENGINE
chmod +x "$work/bin/"*

restore() { # what to cut at, options
  printf '%s' "$1" >"$work/cut"
  shift
  NERONET_REPO_ROOT="$work" NERONET_ENGINE="$work/bin/engine" COMPOSE_PROJECT_NAME=drill NERONET_BACKUP_PROJECT=drill \
    setsid sh "$scripts/ops/restore.sh" "$@" >"$work/log" 2>&1 &
  wait $!
}
word() { cat "$work/data/closed" 2>/dev/null || echo open; }
restored() {
  [ "$(sql 'SELECT id FROM nodes')" = 'of the backup' ] || fail "$1: the database is not that of the backup"
  [ "$(sql 'SELECT count(*) FROM passkeys')" = 0 ] || fail "$1: a passkey of the backup still opens an account"
  [ "$(sql 'SELECT epoch > 7 FROM mesh_epochs')" = t ] || fail "$1: the last step did not run"
  [ "$(cat "$work/data/control_plane_x25519.key")" = 'key of the backup' ] || fail "$1: the key is not that of the backup"
  [ "$(word)" = open ] || fail "$1: the server stays $(word)"
}

"$command" once >"$work/log" 2>&1 || fail 'no backup'
rm "$work/data/closed"
sql "UPDATE nodes SET id = 'live'"
echo 'live key' >"$work/data/control_plane_x25519.key"

restore '' && fail 'live data was replaced without a yes'
[ "$(word) $(sql 'SELECT id FROM nodes')" = 'open live' ] || fail "a restore that was refused leaves the server $(word)"
echo 'PASS: a restore that is refused changes nothing and leaves the server open'

restore 'DROP DATABASE' --replace && fail 'the restore did not break off'
[ "$(word)" = restoring ] || fail "cut before the first change, the server would start: $(word)"
"$command" once >"$work/once" 2>&1 && fail 'half a restore was taken for a good backup'
grep -q 'a restore was not finished' "$work/once" || fail 'the backup does not say why it stops'
echo 'PASS: no backup is made of half a restore'

# Each one is also the repetition of the one before.
for cut in 'CREATE DATABASE' 'pg_restore --no-owner' "find $work/data -mindepth 1 ! -path $work/data/closed -delete" \
  'restic restore' 'digest-all.sql' 'settle-db.sql' "rm -f $work/data/closed"; do
  restore "$cut" --replace && fail "the restore did not break off at: $cut"
  [ "$(word)" = restoring ] || fail "cut before '$cut', the server would start: $(word)"
  echo "PASS: cut before '$cut', the server stays closed"
done
restore '' --replace || fail 'the restore could not be repeated'
restored 'repeated after the cuts'
echo 'PASS: repeated after the cuts, the restore ends well and the server opens'

# On another machine, where nothing is yet.
psql -X -q -d postgres -c 'DROP DATABASE live'
rm -r "$work/data"
mkdir "$work/data"
restore '' || fail 'nothing could be restored into an empty place'
restored 'into an empty place'
echo 'PASS: a restore into an empty place needs no more words and ends open'

NERONET_BACKUP_PROJECT=drill "$command" restore-db --database beside >"$work/log" 2>&1 || fail 'no restore beside the live one'
[ "$(word)" = open ] || fail 'a restore beside the live database closes the server'
echo 'PASS: a restore beside the live database leaves the server open'
echo 'restore checks passed'
