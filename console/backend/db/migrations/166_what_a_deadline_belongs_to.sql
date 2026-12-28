-- ADR 0101: the deadline of a person's switch that acts, and the marks of what does not count, say what they belong to
-- (services/PersonalSwitch.js). What stands there from before does not, and an older server may have run since: it is void.
ALTER TABLE dead_man_switch ADD COLUMN IF NOT EXISTS kept TIMESTAMPTZ[];
UPDATE dead_man_switch SET counted_deadline_at = NULL WHERE counted_deadline_at IS NOT NULL;
UPDATE users SET does_not_count = '{}' WHERE does_not_count <> '{}';
