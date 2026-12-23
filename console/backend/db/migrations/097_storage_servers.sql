-- ADR 0059: what the storage servers (NeroFS) of the network last said is wrong with them.

-- One row for each server of a device. The list is replaced as a whole; an empty one means that all is well.
CREATE TABLE IF NOT EXISTS storage_servers (
    node_id VARCHAR(64) NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    server VARCHAR(64) NOT NULL,
    heard_at TIMESTAMPTZ NOT NULL,
    open JSONB NOT NULL DEFAULT '[]',
    -- It said that it stops for a while. One that was turned off for good has no row.
    stopped BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY (node_id, server)
);
