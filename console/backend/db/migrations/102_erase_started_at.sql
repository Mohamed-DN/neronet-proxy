-- When this server began to erase everything because the switch of the platform had run out. Only a switch with this
-- mark, later than its deadline, is acted on again after a restart: one that an earlier version left half way has been
-- standing still since, and an update must not set it going.
ALTER TABLE dead_man_switch ADD COLUMN IF NOT EXISTS erase_started_at TIMESTAMPTZ;
