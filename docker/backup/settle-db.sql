-- What time has done to a database that was away: restored from a backup, or on a server that was switched off for long.
-- Run before the backend starts. A backup may come from an earlier version, so columns that came later are read as JSON.

-- The lock of NukeEngine.js: a backend that runs is erasing this database right now, and new deadlines would not stop it.
DO $$
BEGIN
  IF NOT pg_try_advisory_xact_lock(1060001) THEN
    RAISE EXCEPTION 'the platform is being erased: stop the backend first, then look at what is left';
  END IF;
END $$;

-- Nodes compare version numbers with the ones they hold. A counter that went back could reach one of those again with
-- other rules and people behind it, so it goes to the time in seconds: ahead of any count of changes, and of what an
-- earlier restore set.
UPDATE mesh_epochs SET epoch = GREATEST(epoch, extract(epoch FROM now())::bigint);

-- Nobody could check in to a dead man's switch meanwhile. Overdue, it would erase everything a minute after the start.
-- It gets its whole time again, a day at least. After a restore so does one the backup caught while it was erasing. On a
-- server that was only off that one stays as it is: it erases on, and nobody may stop it from here (ADR 0081).
UPDATE dead_man_switch d
   SET status = 'active',
       next_deadline_at = NOW() + GREATEST(d.heartbeat_interval_seconds, 86400) * INTERVAL '1 second',
       -- For NukeEngine.js: the time away is dealt with.
       updated_at = NOW()
  FROM users u
 WHERE u.id = d.user_id
   AND (d.status = 'active'
        OR (current_setting('neronet.restored', TRUE) = 'yes' AND d.status = 'triggered' AND (to_jsonb(d) ->> 'erase_started_at')::timestamptz > d.next_deadline_at))
RETURNING CASE d.switch_tier WHEN 'owner_global' THEN 'the whole platform' ELSE 'the account' END AS "dead man's switch of",
          u.username AS "set by", d.next_deadline_at AS "now runs out at";

SELECT 'the whole platform, as soon as the server starts' AS "still being erased"
  FROM dead_man_switch d
 WHERE d.switch_tier = 'owner_global' AND d.status = 'triggered'
   AND (to_jsonb(d) ->> 'erase_started_at')::timestamptz > d.next_deadline_at;

-- Survival mode (ADR 0097). A database from a backup has forgotten what it read of the list of the stand-in, and which halves of
-- keys the judge has: it reads the list again from the start and gives the judge new ones. Its number may be lower than what the
-- others have heard of. The judge goes on from the greater one, and tells it.
DO $$
BEGIN
  IF current_setting('neronet.restored', TRUE) = 'yes' AND to_regclass('stand_in') IS NOT NULL THEN
    UPDATE stand_in SET read_number = NULL, read_up_to = 0, read_whole = FALSE, list_trouble = NULL, settings_hash = NULL,
           phase = NULL, box_at = NULL, drill_until = NULL;
  END IF;
END $$;

-- Asked for with a date, so these stay: whoever changed their mind since can only be asked.
SELECT username AS "account to be deleted", scheduled_deletion_at AS "at, or at the start if past"
  FROM users WHERE scheduled_deletion_at IS NOT NULL ORDER BY scheduled_deletion_at;
