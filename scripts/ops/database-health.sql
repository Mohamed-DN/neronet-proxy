-- Prints one line for every thing that is wrong with PostgreSQL, and nothing when all is well.
-- Reads only. Names no person, no table and no query text: the lines go to the journal.
-- Run by neronet-health.sh, by hand:
--   podman exec -i neronet-gw-postgres-1 psql -XqAt -U neronet -d neronet_db < scripts/ops/database-health.sql
SET default_transaction_read_only = on;
SET statement_timeout = '10s';

WITH others AS (
  SELECT * FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()
), found AS (
  -- Damage on the disk. Counted since the last clean start, and only where data checksums are on.
  SELECT 1 AS place, sum(checksum_failures) || ' damaged pages read: keep the backups, do not delete any' AS line
    FROM pg_stat_database HAVING sum(checksum_failures) > 0
  UNION ALL
  -- PostgreSQL starts cleaning at 200 million and refuses writes near 2,100 million.
  SELECT 2, 'cleaning is behind: oldest transaction number is ' || max(age(datfrozenxid)) / 1000000 || ' million old'
    FROM pg_database HAVING max(age(datfrozenxid)) > 500000000
  UNION ALL
  SELECT 3, 'cleaning is behind: oldest row lock number is ' || max(mxid_age(datminmxid)) / 1000000 || ' million old'
    FROM pg_database HAVING max(mxid_age(datminmxid)) > 600000000
  UNION ALL
  -- An open transaction keeps every old row version since it began.
  SELECT 4, 'a transaction is open since ' || round(extract(epoch FROM now() - min(since)) / 60) || ' minutes'
    FROM (SELECT xact_start AS since FROM others UNION ALL SELECT prepared FROM pg_prepared_xacts) AS open
    HAVING min(since) < now() - interval '1 hour'
  UNION ALL
  SELECT 5, count(DISTINCT pid) || ' sessions wait for a lock since more than 5 minutes'
    FROM pg_locks WHERE NOT granted AND waitstart < now() - interval '5 minutes' HAVING count(*) > 0
  UNION ALL
  SELECT 6, 'connections nearly used up: ' || count(*) || ' of ' || current_setting('max_connections')
    FROM others HAVING count(*) > 0.9 * current_setting('max_connections')::int
  UNION ALL
  -- The log of changes grows without end when a copy that is gone still holds its place.
  SELECT 7, 'the log of changes takes ' || round(sum(size) / 1048576) || ' MiB'
    FROM pg_ls_waldir() HAVING sum(size) > 3 * pg_size_bytes(current_setting('max_wal_size'))
                                              + pg_size_bytes(current_setting('wal_keep_size'))
  UNION ALL
  SELECT 8, 'the archive of the log of changes fails since ' || round(extract(epoch FROM now() - last_failed_time) / 60) || ' minutes'
    FROM pg_stat_archiver
   WHERE current_setting('archive_mode') <> 'off' AND last_failed_time > coalesce(last_archived_time, '-infinity')
)
SELECT line FROM found ORDER BY place;
