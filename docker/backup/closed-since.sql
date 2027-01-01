-- After a restore, what was used or withdrawn since the backup would work again. Invitations, enrolment keys and sign-ins in
-- the console are easy to make anew, so they end. The key that the server's own configuration names stays, and so do the
-- devices and the apps of people: they go on after a restore.
WITH ended AS (UPDATE preauth_keys SET revoked_at = NOW()
  WHERE id <> 'pak_bootstrap_admin' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())
    AND (max_uses IS NULL OR used_count < max_uses) RETURNING 1)
SELECT count(*) AS "enrolment keys ended: make new ones" FROM ended HAVING count(*) > 0;
SELECT to_regclass('invitations') IS NOT NULL AS has_invitations, to_regclass('console_sessions') IS NOT NULL AS has_sessions \gset
\if :has_invitations
WITH ended AS (UPDATE invitations SET revoked_at = NOW()
  WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > NOW() RETURNING 1)
SELECT count(*) AS "open invitations ended: make new ones" FROM ended HAVING count(*) > 0;
\endif
\if :has_sessions
UPDATE refresh_tokens SET revoked = TRUE, revoked_at = NOW() WHERE session_id IS NOT NULL AND revoked_at IS NULL;
WITH ended AS (UPDATE console_sessions SET revoked_at = NOW(), revocation_reason = 'restore'
  WHERE revoked_at IS NULL AND expires_at > NOW() RETURNING 1)
SELECT count(*) AS "console sessions ended: sign in again" FROM ended HAVING count(*) > 0;
\endif

SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'nodes'
  AND column_name = 'pass_ends_at') AS has_passes \gset
\if :has_passes
-- The server takes their devices away as it starts.
WITH ended AS (UPDATE nodes SET pass_ends_at = NOW() WHERE pass_ends_at > NOW() RETURNING 1)
SELECT count(*) AS "passes for visitors ended: make new ones" FROM ended HAVING count(*) > 0;
\endif

SELECT to_regclass('service_links') IS NOT NULL AS has_links \gset
\if :has_links
WITH ended AS (DELETE FROM service_links RETURNING 1)
SELECT count(*) AS "links from the Internet ended: make new ones" FROM ended HAVING count(*) > 0;
\endif

SELECT to_regclass('passkeys') IS NOT NULL AS has_passkeys \gset
\if :has_passkeys
-- One that was removed since the backup, with a lost phone for example, would open the account again.
WITH ended AS (DELETE FROM passkeys RETURNING 1)
SELECT count(*) AS "passkeys removed: sign in with the password and add new ones" FROM ended HAVING count(*) > 0;
\endif

SELECT to_regclass('bot_commands') IS NOT NULL AS has_commands \gset
\if :has_commands
-- What waits at Telegram meanwhile finds nobody who may ask for it.
WITH ended AS (DELETE FROM bot_commands RETURNING 1)
SELECT count(*) AS "people whose commands in Telegram ended: allow them again" FROM ended HAVING count(*) > 0;
DELETE FROM bot_senders_waiting;
WITH ended AS (UPDATE bots SET sender_id = NULL, sender_name = NULL WHERE sender_id IS NOT NULL RETURNING 1)
SELECT count(*) AS "bots that wrote to the bot of the server ended: connect them again" FROM ended HAVING count(*) > 0;
\endif

-- Whatever else was closed since the backup is open again: what to go through, and from when.
SELECT max(created_at) AS "the backup knows nothing after" FROM audit_events;
SELECT to_regclass('space_providers') IS NOT NULL AS has_file_servers \gset
\if :has_file_servers
SELECT name AS "file server", token_made_at AS "its token in the backup is of" FROM space_providers ORDER BY name;
SELECT 'Spaces ordered after that moment are still open on the file server. The page of the file servers shows them once it reports.' AS "to look at" FROM space_providers LIMIT 1;
\endif
