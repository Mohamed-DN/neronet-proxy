-- ADR 0056: an alert that reached nobody, because no browser was turned on or none could be told, stays open. Those from
-- before count as told, so that an update does not ring about old things.
ALTER TABLE alerts_told ADD COLUMN IF NOT EXISTS reached BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE alerts_told ALTER COLUMN reached SET DEFAULT FALSE;

-- How much room is left where this server keeps its data (services/ServerDisk.js).
CREATE TABLE IF NOT EXISTS server_disk (
    only_row BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (only_row),
    free_bytes BIGINT NOT NULL,
    total_bytes BIGINT NOT NULL,
    level VARCHAR(8) NOT NULL CHECK (level IN ('fine', 'low', 'full')),
    -- When it became as it is, so that each time is news once.
    since TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    measured_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
