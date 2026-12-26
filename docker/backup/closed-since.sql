-- After a restore, whatever was closed since the backup is open again: what to go through, and from when.
SELECT max(created_at) AS "the backup knows nothing after" FROM audit_events;
SELECT to_regclass('space_providers') IS NOT NULL AS has_file_servers \gset
\if :has_file_servers
SELECT name AS "file server", token_made_at AS "its token in the backup is of" FROM space_providers ORDER BY name;
\endif
