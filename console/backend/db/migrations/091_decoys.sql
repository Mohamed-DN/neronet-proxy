-- ADR 0055: decoys. A TCP port of a device that nobody has a reason to use, and who tried it.
CREATE TABLE IF NOT EXISTS decoys (
    id VARCHAR(64) PRIMARY KEY,
    organization_id VARCHAR(64) NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    node_id VARCHAR(64) NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    kind VARCHAR(16) NOT NULL CHECK (kind IN ('files', 'desktop', 'ssh', 'database', 'web', 'other')),
    port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
    -- What the device last said: it holds the decoy, or something really listens there and it left the port alone.
    -- 'waiting' until it has said either.
    state VARCHAR(8) NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'active', 'in_use')),
    created_by VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (node_id, port)
);
CREATE INDEX IF NOT EXISTS idx_decoys_organization ON decoys (organization_id);

-- One row for a device and a decoy until somebody has looked at it; what comes later starts another.
CREATE TABLE IF NOT EXISTS decoy_touches (
    id VARCHAR(64) PRIMARY KEY,
    decoy_id VARCHAR(64) NOT NULL REFERENCES decoys(id) ON DELETE CASCADE,
    source_node_id VARCHAR(64) REFERENCES nodes(id) ON DELETE SET NULL,
    -- As they were then: the device may be renamed or removed before anybody looks.
    source_name VARCHAR(255),
    -- Empty for everything that came from no device the one with the decoy has to do with.
    source_address VARCHAR(45) NOT NULL,
    last_address VARCHAR(45) NOT NULL,
    person_user_id VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
    -- Connections opened, and those that then sent something.
    opened BIGINT NOT NULL,
    spoke BIGINT NOT NULL,
    first_at TIMESTAMPTZ NOT NULL,
    last_at TIMESTAMPTZ NOT NULL,
    -- When it became an event in the history. Their number an hour is limited.
    alarmed_at TIMESTAMPTZ,
    reviewed_at TIMESTAMPTZ,
    reviewed_by VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_decoy_touches_open
    ON decoy_touches (decoy_id, source_address) WHERE reviewed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_decoy_touches_last ON decoy_touches (last_at);

-- Devices that look at every port on purpose (a network scanner, a monitoring program): nothing is kept about them.
CREATE TABLE IF NOT EXISTS decoy_expected (
    node_id VARCHAR(64) PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
    created_by VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
