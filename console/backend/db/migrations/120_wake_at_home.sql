-- ADR 0073: a computer of the home network that sleeps is woken when somebody opens it, if an administrator wants that.
ALTER TABLE services ADD COLUMN IF NOT EXISTS wake BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE services DROP CONSTRAINT IF EXISTS services_wake_check;
ALTER TABLE services ADD CONSTRAINT services_wake_check CHECK (NOT wake OR lan_host IS NOT NULL);
-- Whether the device beside it knows how to wake it. What it needs for that stays on the device.
ALTER TABLE services ADD COLUMN IF NOT EXISTS lan_wakes BOOLEAN NOT NULL DEFAULT FALSE;
