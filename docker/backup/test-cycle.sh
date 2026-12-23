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

mkdir "$work/data" "$work/bin" "$work/cache"
echo key >"$work/data/key"
export RESTIC_PASSWORD=only-for-this-test RESTIC_CACHE_DIR="$work/cache"
export NERONET_BACKUP_PRIMARY="$work/repo" NERONET_BACKUP_SOURCE="$work/data" NERONET_BACKUP_GATEWAY="$work/none"
export NERONET_BACKUP_STATE="$work/state" NERONET_BACKUP_CHECK_SUBSET=100%

# A restic in front of the real one that spoils what is read back, as $work/damage says.
restic=$(command -v restic)
cat >"$work/bin/restic" <<EOF
#!/bin/sh
case " \$* " in
  *" dump "*)
    case \$(cat "$work/damage" 2>/dev/null) in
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
snapshots() { "$restic" -r "$work/repo" snapshots --json | jq length; }

mkdir -p /work/backup.killed
cycle || fail 'a good dump larger than a pipe was refused'
[ ! -e /work/backup.killed ] || fail 'the work of a killed cycle was left behind'
echo 'PASS: a good dump larger than a pipe is accepted'
first=$(snapshots)
good=$("$restic" -r "$work/repo" snapshots --json | jq -r '.[].id' | sort)

for damage in start list end; do
  echo "$damage" >"$work/damage"
  sleep 1
  cycle && fail "a dump damaged at its $damage was accepted"
  grep -q 'cannot be read back' "$work/log" || fail "the damage at the $damage was not named"
  [ "$(snapshots)" -eq $((first * 2)) ] || fail "$(snapshots) snapshots after a failure, expected $((first * 2))"
  echo "PASS: a dump damaged at its $damage is refused, and only the newest failed set is kept"
done

# The database is away: nothing complete is written, so what was there stays.
newest=$(sed -n 's/^failed_set=//p' "$work/state")
sleep 1
PGPORT=1 cycle && fail 'a cycle without a database succeeded'
[ "$(snapshots)" -eq $((first * 2)) ] || fail 'an attempt that broke off left something behind'
[ "$(sed -n 's/^failed_set=//p' "$work/state")" = "$newest" ] || fail 'the newest complete set was forgotten'
echo 'PASS: an attempt that broke off leaves nothing'

rm "$work/damage"
sleep 1
cycle || fail 'the cycle after the failures was refused'
[ "$(snapshots)" -eq $((first * 2)) ] || fail 'the failed set is still there after a success'
for id in $good; do
  "$restic" -r "$work/repo" snapshots --json | jq -e --arg id "$id" 'any(.id == $id)' >/dev/null ||
    fail 'a good copy made before the failures is gone'
done
echo 'PASS: a success clears the failed set and keeps the good copies'
echo 'backup cycle checks passed'
