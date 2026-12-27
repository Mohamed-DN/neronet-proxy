#!/bin/sh
# Whole backup cycles against a real PostgreSQL and a real repository: a good dump passes, a damaged one does not, and
# attempts that fail do not pile up.
set -eu
command=${NERONET_BACKUP_COMMAND:-/usr/local/bin/neronet-backup}
work=$(mktemp -d /work/cycle-test.XXXXXX)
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
pg_ctl -D "$work/pg" -l "$work/pg.log" -o "-k $work -p 5546 -c listen_addresses=''" -w start >/dev/null
export PGHOST="$work" PGPORT=5546 PGDATABASE=postgres PGUSER=neronet
# Far more than a pipe holds, and nothing that repeats.
psql -X -q -v ON_ERROR_STOP=1 -c "CREATE TABLE nodes AS SELECT i AS id,
  (SELECT string_agg(md5(random()::text || i || j), '') FROM generate_series(1, 32) j) AS padding
  FROM generate_series(1, 4000) i"
psql -X -q -v ON_ERROR_STOP=1 -c 'CREATE TABLE node_credentials (id int); CREATE TABLE audit_checkpoints (id int)'

mkdir "$work/data" "$work/bin" "$work/cache"
echo key >"$work/data/key"
export RESTIC_PASSWORD=only-for-this-test RESTIC_CACHE_DIR="$work/cache"
export NERONET_BACKUP_PRIMARY="$work/repo" NERONET_BACKUP_SOURCE="$work/data" NERONET_BACKUP_GATEWAY="$work/none"
export NERONET_BACKUP_SECONDARY="$work/second" RESTIC_SECONDARY_PASSWORD=only-for-this-test
export NERONET_BACKUP_STATE="$work/state" NERONET_BACKUP_CHECK_SUBSET=100%

# A restic in front of the real one that spoils what is read back, as $work/damage says.
restic=$(command -v restic)
cat >"$work/bin/restic" <<EOF
#!/bin/sh
case " \$* " in
  *" dump "*)
    case \$(cat "$work/damage" 2>/dev/null) in
      hang) : >"$work/reading"; exec sleep 5 ;;
      start) "$restic" "\$@" | tr 'P' 'Q'; exit 0 ;;
      list) "$restic" "\$@" | head -c 200; exit 0 ;;
      end) "$restic" "\$@" | head -c 1000000; exit 1 ;;
    esac
    ;;
esac
exec "$restic" "\$@"
EOF
chmod +x "$work/bin/restic"
PATH="$work/bin:$PATH"

cycle() { "$command" once >"$work/log" 2>&1; }
snapshots() { "$restic" -r "$work/${1:-repo}" snapshots --json | jq length; }
failed_set() {
  "$restic" -r "$work/repo" snapshots --tag failed,manifest --json |
    jq -r '.[].tags[] | select(startswith("set:")) | ltrimstr("set:")'
}

mkdir -p /work/backup.killed
cycle || fail 'a good dump larger than a pipe was refused'
[ ! -e /work/backup.killed ] || fail 'the work of a killed cycle was left behind'
echo 'PASS: a good dump larger than a pipe is accepted'
first=$(snapshots)
[ "$(snapshots second)" -eq "$first" ] || fail 'the good set is not in the secondary repository'
good_set=$("$command" resolve-set primary latest)
good=$("$restic" -r "$work/repo" snapshots --json | jq -r '.[].id' | sort)

for damage in start list end; do
  echo "$damage" >"$work/damage"
  sleep 1
  cycle && fail "a dump damaged at its $damage was accepted"
  grep -q 'cannot be read back' "$work/log" || fail "the damage at the $damage was not named"
  [ "$(snapshots)" -eq $((first * 2)) ] || fail "$(snapshots) snapshots after a failure, expected $((first * 2))"
  echo "PASS: a dump damaged at its $damage is refused, and only the newest failed set is kept"
  [ "$(snapshots second)" -eq "$first" ] || fail 'a failed set was copied to the secondary repository'
done

# As after an update, when another container takes over: it knows only what the repository says.
rm "$work/state"
[ "$("$command" resolve-set primary latest)" = "$good_set" ] || fail 'the latest set to restore is one that failed'
"$command" sets primary | grep "$(failed_set)" | grep -q FAILED || fail 'the list does not say which set failed'
echo 'PASS: a restore of the latest set takes the last good one'

# The power goes while the dump is read back: nothing after it runs, and the copy is there without anybody having
# looked at it.
echo hang >"$work/damage"
sleep 1
"$command" once >"$work/log" 2>&1 &
killed=$!
tries=0
until [ -e "$work/reading" ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || fail 'the cycle did not get to its check'
  sleep 1
done
pkill -KILL -P "$killed" || true
kill -KILL "$killed" 2>/dev/null || true
wait "$killed" 2>/dev/null || true
[ "$("$command" resolve-set primary latest)" = "$good_set" ] || fail 'the latest set to restore is one that nobody checked'
"$command" sets primary | grep -q UNCHECKED || fail 'the list does not say which set was not checked'
echo end >"$work/damage"
sleep 1
cycle && fail 'a damaged dump was accepted after a killed cycle'
[ "$(snapshots)" -eq $((first * 2)) ] || fail 'the set of the killed cycle was left behind'
echo 'PASS: a set that was never checked is not taken for a good one'

# The database is away: nothing complete is written, so what was there stays.
newest=$(failed_set)
sleep 1
PGPORT=1 cycle && fail 'a cycle without a database succeeded'
[ "$(snapshots)" -eq $((first * 2)) ] || fail 'an attempt that broke off left something behind'
[ "$(failed_set)" = "$newest" ] || fail 'the newest complete set was forgotten'
echo 'PASS: an attempt that broke off leaves nothing'

# A restic that is killed leaves its lock in the repository. Nothing may wait for it, or call the next copy a failed one.
rm "$work/damage"
mkfifo "$work/never"
"$restic" -r "$work/repo" backup --stdin <"$work/never" >/dev/null 2>&1 &
killed=$!
exec 8>"$work/never"
tries=0
until [ -n "$(ls "$work/repo/locks")" ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || fail 'restic did not lock the repository'
  sleep 1
done
kill -KILL "$killed"
exec 8>&-
wait "$killed" 2>/dev/null || true
sleep 1
cycle || fail 'the cycle after the failures was refused'
[ "$(snapshots)" -eq $((first * 2)) ] || fail 'the failed set is still there after a success'
[ "$(snapshots second)" -eq $((first * 2)) ] || fail 'the new set is not in the secondary repository'
for id in $good; do
  "$restic" -r "$work/repo" snapshots --json | jq -e --arg id "$id" 'any(.id == $id)' >/dev/null ||
    fail 'a good copy made before the failures is gone'
done
echo 'PASS: a lock left by a killed restic does not spoil the next copy'
echo 'PASS: a success clears the failed set and keeps the good copies'
# A restore over a database reads the dump first: one that cannot be read drops nothing.
psql -X -q -v ON_ERROR_STOP=1 -c 'CREATE DATABASE restore_target'
psql -X -q -v ON_ERROR_STOP=1 -d restore_target -c 'CREATE TABLE kept (id int)'
for damage in start end; do
  echo "$damage" >"$work/damage"
  NERONET_BACKUP_PROJECT=drill "$command" restore-db --database restore_target --replace >"$work/log" 2>&1 &&
    fail "a dump damaged at its $damage was restored"
  [ "$(psql -X -At -d restore_target -c "SELECT to_regclass('kept')")" = kept ] ||
    fail "the database was dropped for a dump damaged at its $damage"
done
rm "$work/damage"
NERONET_BACKUP_PROJECT=drill "$command" restore-db --database restore_target --replace >"$work/log" 2>&1 ||
  fail 'a good dump was not restored over a database'
[ "$(psql -X -At -d restore_target -c 'SELECT count(*) FROM nodes')" -eq 4000 ] || fail 'the restore is not whole'
echo 'PASS: a restore over a database drops it only for a dump that can be read'

# A set without the keys of the server brings back another server. A new one has none yet, and nothing to lose.
rm "$work/data/key"
sleep 1
cycle || fail 'a new server got no backup'
new=$("$command" resolve-set primary latest)
echo 'PASS: a server that is new gets its first backup'
for lost in 'node_credentials control_plane_x25519.key' 'audit_checkpoints audit_checkpoint_ed25519.pem'; do
  table=${lost% *} file=${lost#* }
  psql -X -q -v ON_ERROR_STOP=1 -c "INSERT INTO $table VALUES (1)"
  for state in missing empty; do
    [ "$state" = missing ] || : >"$work/data/$file"
    sleep 1
    cycle && fail "a set whose $file is $state was taken for a good one"
    grep -q "$file" "$work/log" || fail "nobody says that $file is $state"
    [ "$("$command" resolve-set primary latest)" = "$new" ] || fail "the latest set to restore is one whose $file is $state"
  done
  echo key >"$work/data/$file"
  sleep 1
  cycle || fail "a set with $file was refused"
  new=$("$command" resolve-set primary latest)
  echo "PASS: once it is used, a set without $file is refused"
done
rm "$work/data/control_plane_x25519.key"
sleep 1
SOVEREIGN_CONTROL_PLANE_KEY=in-the-settings cycle || fail 'a key that is in .env was looked for in the volume'
echo 'PASS: a key that is kept in .env is not looked for in the volume'
echo 'backup cycle checks passed'
