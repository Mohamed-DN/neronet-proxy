-- Rules hold their port bounds explicitly: first port 0 to 65535, last port 1 to 65535. Stored rules are
-- rewritten to that form and a constraint keeps it, also for rules that an instance of an earlier version saves
-- while it is still running or after a rollback. Every version compiles a rule in this form to the same policy.
--
-- Each rewritten rule is named in the database log, with its bounds before and after. Nodes fetch a policy only
-- when its epoch moves, so the epochs advance when any rule is rewritten. Idempotent: a second run finds nothing
-- to rewrite.
DO $$
DECLARE
  r RECORD;
  touched INTEGER := 0;
BEGIN
  -- The lock every save of a rule takes (services/AclPolicyGuard.js, 0x0A1C0028), so no edit is overwritten.
  PERFORM pg_advisory_xact_lock(169607208);
  FOR r IN
    WITH bounds AS (
      SELECT id, action, port_start AS old_start, port_end AS old_end,
             CASE WHEN port_start > 65535 OR port_end < 0 THEN 65535 ELSE GREATEST(port_start, 0) END AS new_start,
             CASE WHEN port_start > 65535 OR port_end < 0 THEN 1
                  WHEN port_end = 0 AND port_start > 0 AND action = 'ACCEPT' THEN port_start
                  WHEN port_end = 0 THEN 65535
                  ELSE LEAST(port_end, 65535) END AS new_end
        FROM acl_rules
    )
    UPDATE acl_rules a SET port_start = b.new_start, port_end = b.new_end, updated_at = NOW()
      FROM bounds b
     WHERE a.id = b.id AND (b.new_start <> b.old_start OR b.new_end <> b.old_end)
    RETURNING a.id, a.action, b.old_start, b.old_end, b.new_start, b.new_end
  LOOP
    touched := touched + 1;
    RAISE WARNING 'migration 064: rule % (%) ports % to % are now % to %',
      r.id, r.action, r.old_start, r.old_end, r.new_start, r.new_end;
  END LOOP;
  IF touched > 0 THEN
    UPDATE mesh_epochs SET epoch = epoch + 1, updated_at = NOW() WHERE name IN ('acl', 'netmap');
  END IF;
END $$;

ALTER TABLE acl_rules DROP CONSTRAINT IF EXISTS acl_rules_ports_check;
ALTER TABLE acl_rules ADD CONSTRAINT acl_rules_ports_check
  CHECK (port_start BETWEEN 0 AND 65535 AND port_end BETWEEN 1 AND 65535);
