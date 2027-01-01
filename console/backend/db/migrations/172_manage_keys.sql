-- ADR 0108: keys with which a program manages the network. The program keeps the private half and signs each request; here is
-- only the public half, so nothing in this table opens anything.

-- Stands in every signature, so that what was signed for one server is worth nothing at another.
CREATE TABLE IF NOT EXISTS manage_server (
    one BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (one),
    id VARCHAR(64) NOT NULL
);

CREATE TABLE IF NOT EXISTS manage_keys (
    id VARCHAR(64) PRIMARY KEY,
    organization_id VARCHAR(64) NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name VARCHAR(64) NOT NULL,
    -- A point of P-256 (65 bytes in base64), and its SHA-256, by which a request names it.
    public_key VARCHAR(88) NOT NULL,
    fingerprint CHAR(64) NOT NULL UNIQUE,
    -- {"services": "write", "devices": "read"}
    can JSONB NOT NULL CHECK (jsonb_typeof(can) = 'object' AND can <> '{}'),
    created_by VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- Whoever made it had signed in at NeroID: it works for as long as NeroID says yes.
    by_provider BOOLEAN NOT NULL DEFAULT FALSE,
    -- NULL: no end, but for one that nobody used for 90 days.
    expires_at TIMESTAMPTZ CHECK (expires_at <= created_at + INTERVAL '366 days'),
    -- When somebody last said that it is still needed.
    kept_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    asked_from VARCHAR(64) NOT NULL,
    ended_at TIMESTAMPTZ,
    ended_why VARCHAR(16) CHECK (ended_why IN ('person', 'maker', 'password', 'restore')),
    -- A day and no time, as in migration 133.
    last_used_on DATE,
    CHECK ((ended_at IS NULL) = (ended_why IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_manage_keys_organization ON manage_keys (organization_id);
CREATE INDEX IF NOT EXISTS idx_manage_keys_maker ON manage_keys (created_by) WHERE ended_at IS NULL;

-- A program that asked to be connected, until somebody types its code in the console.
CREATE TABLE IF NOT EXISTS manage_asks (
    fingerprint CHAR(64) PRIMARY KEY,
    public_key VARCHAR(88) NOT NULL,
    program VARCHAR(64) NOT NULL,
    asked_from VARCHAR(64) NOT NULL,
    code_hash CHAR(64) NOT NULL UNIQUE,
    ends_at TIMESTAMPTZ NOT NULL
);

-- What was signed once is taken once.
CREATE TABLE IF NOT EXISTS manage_nonces (
    fingerprint CHAR(64) NOT NULL,
    nonce VARCHAR(64) NOT NULL,
    until TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (fingerprint, nonce)
);
CREATE INDEX IF NOT EXISTS idx_manage_nonces_until ON manage_nonces (until);

-- Changes that a key prepared. They are done all together or not at all, and only once somebody approved what `shown` says.
CREATE TABLE IF NOT EXISTS manage_plans (
    id VARCHAR(64) PRIMARY KEY,
    key_id VARCHAR(64) NOT NULL REFERENCES manage_keys(id) ON DELETE CASCADE,
    organization_id VARCHAR(64) NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    -- Made by the program: after a lost answer it sends the same again, and nothing is done twice.
    act_id VARCHAR(64) NOT NULL,
    -- SHA-256 of the steps.
    same CHAR(64) NOT NULL,
    steps JSONB NOT NULL,
    changes INTEGER NOT NULL,
    shown JSONB NOT NULL,
    -- SHA-256 of `shown`. Whoever approves sends it back, and it is worked out again in the transaction that does it.
    mark CHAR(64) NOT NULL,
    state VARCHAR(16) NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'applied', 'rejected', 'changed')),
    at_once BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ends_at TIMESTAMPTZ NOT NULL,
    decided_at TIMESTAMPTZ,
    decided_by VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
    result JSONB,
    CHECK ((state = 'waiting') = (decided_at IS NULL)),
    UNIQUE (key_id, act_id)
);
CREATE INDEX IF NOT EXISTS idx_manage_plans_organization ON manage_plans (organization_id, state);

-- A name is an address in this network. For a month whoever approves something reads what it was called before.
CREATE TABLE IF NOT EXISTS manage_renames (
    organization_id VARCHAR(64) NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    target_id VARCHAR(64) NOT NULL,
    before VARCHAR(64) NOT NULL,
    at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS idx_manage_renames_target ON manage_renames (target_id, at);

-- As for the keys of migration 133: it ends with who made it, here, so that no writer can forget it. A new password ends it
-- too, whoever set it: somebody else had the old one, perhaps.
CREATE OR REPLACE FUNCTION end_manage_keys_of_maker() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
    person VARCHAR := CASE TG_TABLE_NAME WHEN 'users' THEN to_jsonb(OLD) ->> 'id' ELSE to_jsonb(OLD) ->> 'user_id' END;
    gone BOOLEAN := TG_TABLE_NAME = 'users' AND TG_OP = 'DELETE';
    password BOOLEAN := TG_TABLE_NAME = 'users' AND TG_OP = 'UPDATE'
        AND to_jsonb(OLD) ->> 'password_hash' IS DISTINCT FROM to_jsonb(NEW) ->> 'password_hash';
BEGIN
    UPDATE manage_keys SET ended_at = NOW(), ended_why = CASE WHEN password THEN 'password' ELSE 'maker' END
     WHERE created_by = person AND ended_at IS NULL
       AND (gone OR password OR NOT runs_organisation(created_by, organization_id));
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;

DROP TRIGGER IF EXISTS manage_keys_member ON memberships;
CREATE TRIGGER manage_keys_member AFTER DELETE OR UPDATE OF role, user_id, organization_id ON memberships
    FOR EACH ROW EXECUTE FUNCTION end_manage_keys_of_maker();
DROP TRIGGER IF EXISTS manage_keys_account ON users;
CREATE TRIGGER manage_keys_account AFTER UPDATE OF status, role, organization_id, provider_refused_at, password_hash ON users
    FOR EACH ROW EXECUTE FUNCTION end_manage_keys_of_maker();
DROP TRIGGER IF EXISTS manage_keys_account_gone ON users;
CREATE TRIGGER manage_keys_account_gone BEFORE DELETE ON users
    FOR EACH ROW EXECUTE FUNCTION end_manage_keys_of_maker();
