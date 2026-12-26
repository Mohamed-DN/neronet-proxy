-- ADR 0080: what NeroFS says is wrong with it, brought by the program beside a file server that has no NeroNet node.

ALTER TABLE space_providers
    -- FALSE: the program only brings alerts, and nobody can ask for a space there.
    ADD COLUMN IF NOT EXISTS gives_spaces BOOLEAN NOT NULL DEFAULT TRUE,
    -- When the program last brought its lists, also an empty one, and when it did so again after an absence.
    ADD COLUMN IF NOT EXISTS storage_said_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS storage_resumed_at TIMESTAMPTZ;

-- One row for each NeroFS beside the file server, as storage_servers has them for a device.
CREATE TABLE IF NOT EXISTS provider_storage (
    provider_id VARCHAR(64) NOT NULL REFERENCES space_providers(id) ON DELETE CASCADE,
    server VARCHAR(64) NOT NULL,
    heard_at TIMESTAMPTZ NOT NULL,
    open JSONB NOT NULL DEFAULT '[]',
    stopped BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY (provider_id, server)
);
