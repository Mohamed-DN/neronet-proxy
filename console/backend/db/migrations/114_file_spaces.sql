-- ADR 0071: file spaces on request. A provider is a program beside a file server that fetches orders with a token of its
-- own. NeroNet decides who gets a space; the file server makes it and has the last word on names, limits and passwords.
CREATE TABLE IF NOT EXISTS space_providers (
    id VARCHAR(64) PRIMARY KEY,
    organization_id VARCHAR(64) NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    kind VARCHAR(16) NOT NULL DEFAULT 'file_space' CHECK (kind IN ('file_space')),
    name VARCHAR(64) NOT NULL,
    -- What people type, as an administrator wrote it. Never taken from an answer of the provider.
    host VARCHAR(253) NOT NULL,
    -- Off until an administrator says otherwise: then only the people in space_rights can ask, and administrators.
    everyone_may_ask BOOLEAN NOT NULL DEFAULT FALSE,
    -- The largest size anybody can ask for.
    max_gib INTEGER NOT NULL CHECK (max_gib BETWEEN 1 AND 1048576),
    -- Whoever gets a space is let into this service, so that their devices reach the file server.
    service_id VARCHAR(64) REFERENCES services(id) ON DELETE SET NULL,
    -- SHA-256 of 256 random bits. The token itself is shown once and kept nowhere.
    token_hash CHAR(64) NOT NULL UNIQUE,
    token_made_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_seen_at TIMESTAMPTZ,
    created_by VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_space_providers_organization ON space_providers (organization_id);

-- Who may ask, and what they get without waiting for a yes (0: nothing).
CREATE TABLE IF NOT EXISTS space_rights (
    provider_id VARCHAR(64) NOT NULL REFERENCES space_providers(id) ON DELETE CASCADE,
    user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    free_spaces INTEGER NOT NULL DEFAULT 0 CHECK (free_spaces BETWEEN 0 AND 1000),
    free_gib INTEGER NOT NULL DEFAULT 0 CHECK (free_gib BETWEEN 0 AND 1048576),
    PRIMARY KEY (provider_id, user_id)
);

CREATE TABLE IF NOT EXISTS spaces (
    id VARCHAR(64) PRIMARY KEY,
    provider_id VARCHAR(64) NOT NULL REFERENCES space_providers(id) ON DELETE CASCADE,
    -- NULL once the account is gone: the files stay, and an administrator still sees whose name they had.
    user_id VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
    name VARCHAR(20) NOT NULL CHECK (name ~ '^[a-z][a-z0-9-]*[a-z0-9]$'),
    size_gib INTEGER NOT NULL CHECK (size_gib BETWEEN 1 AND 1048576),
    reason VARCHAR(300) NOT NULL DEFAULT '',
    -- waiting for a yes, being made, open, being closed, closed, or never made (denied, withdrawn, failed).
    status VARCHAR(10) NOT NULL DEFAULT 'waiting'
        CHECK (status IN ('waiting', 'making', 'open', 'closing', 'closed', 'denied', 'withdrawn', 'failed')),
    -- The number the file server gave it. Every later order names it, so that none hits another space of that name.
    number BIGINT,
    -- Why it failed, as a code.
    failure VARCHAR(32),
    used_bytes NUMERIC(20) CHECK (used_bytes >= 0),
    -- When the first password was asked for. There is no second one this way.
    password_at TIMESTAMPTZ,
    decided_by VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
    decided_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (number IS NOT NULL OR status NOT IN ('open', 'closing', 'closed'))
);
-- A closed space keeps its name, here as on the file server.
CREATE UNIQUE INDEX IF NOT EXISTS idx_spaces_name ON spaces (provider_id, name)
    WHERE status NOT IN ('denied', 'withdrawn', 'failed');
CREATE UNIQUE INDEX IF NOT EXISTS idx_spaces_number ON spaces (provider_id, number) WHERE number IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_spaces_user ON spaces (user_id);

-- The accesses that exist because of a space. Each is taken away when no open space needs it any more, also after the
-- space or its provider is gone from here.
CREATE TABLE IF NOT EXISTS space_grants (
    grant_id VARCHAR(64) PRIMARY KEY REFERENCES service_grants(id) ON DELETE CASCADE
);

-- Who had the access taken away by hand. No space gives it back, until somebody gives it by hand.
CREATE TABLE IF NOT EXISTS space_grants_refused (
    service_id VARCHAR(64) NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (service_id, user_id)
);

CREATE TABLE IF NOT EXISTS space_orders (
    id VARCHAR(64) PRIMARY KEY,
    space_id VARCHAR(64) NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    kind VARCHAR(16) NOT NULL CHECK (kind IN ('make', 'limit', 'close', 'first_password')),
    size_gib INTEGER CHECK (size_gib BETWEEN 1 AND 1048576),
    status VARCHAR(8) NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'done', 'refused', 'expired')),
    -- A code, never the text of an answer.
    refusal VARCHAR(32),
    asked_by VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    answered_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_space_orders_waiting ON space_orders (space_id, created_at) WHERE status = 'waiting';
