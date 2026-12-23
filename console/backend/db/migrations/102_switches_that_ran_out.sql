-- From this version on a switch of the platform that has run out is acted on again after a restart, until everything is
-- erased. One that an earlier version left half way has been standing still since: an update must not set it going.
UPDATE dead_man_switch SET status = 'deactivated', updated_at = NOW()
 WHERE switch_tier = 'owner_global' AND status = 'triggered';
