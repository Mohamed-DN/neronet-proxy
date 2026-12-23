-- ADR 0059: what the storage servers (NeroFS) of the network last said is wrong with them.

-- One row for each server of a device. The list is replaced as a whole; an empty one means that all is well.
CREATE TABLE IF NOT EXISTS storage_servers (
    node_id VARCHAR(64) NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    server VARCHAR(64) NOT NULL,
    heard_at TIMESTAMPTZ NOT NULL,
    open JSONB NOT NULL DEFAULT '[]',
    -- It said that it stops for a while. One that was turned off for good has no row.
    stopped BOOLEAN NOT NULL DEFAULT FALSE,
    -- When the device was last heard again after an absence. Silence counts from then: its server had no chance before.
    resumed_at TIMESTAMPTZ,
    PRIMARY KEY (node_id, server)
);

-- The device that causes an alert by what it says itself. One device may not ring all the time.
ALTER TABLE alerts_told ADD COLUMN IF NOT EXISTS device VARCHAR(64);
CREATE INDEX IF NOT EXISTS alerts_told_device ON alerts_told (device, told_at) WHERE device IS NOT NULL;
