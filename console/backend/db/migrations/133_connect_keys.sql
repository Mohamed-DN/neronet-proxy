-- ADR 0084: keys for other programs. A key is not a person: it opens only what routes/connect.js knows.

CREATE TABLE IF NOT EXISTS connect_keys (
    id VARCHAR(64) PRIMARY KEY,
    organization_id VARCHAR(64) NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name VARCHAR(64) NOT NULL,
    -- Of the whole key. The key itself is shown once and kept nowhere.
    key_hash CHAR(64) NOT NULL UNIQUE,
    can TEXT[] NOT NULL CHECK (cardinality(can) > 0 AND can <@ ARRAY['devices', 'services', 'alerts', 'wake']),
    -- The thing of a home network that it may wake. Gone with the service, and nothing takes its place.
    wake_service_id VARCHAR(64) REFERENCES services(id) ON DELETE SET NULL,
    -- A waking the program asked for, until the device beside that thing hears of it.
    wake_asked_at TIMESTAMPTZ,
    created_by VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    ended_at TIMESTAMPTZ,
    -- Somebody ended it, its maker left or lost the role, or a backup was restored.
    ended_why VARCHAR(16) CHECK (ended_why IN ('person', 'maker', 'restore')),
    -- A day and no time: a program that asks every minute would draw a picture of who is at home.
    last_used_on DATE,
    CHECK ((ended_at IS NULL) = (ended_why IS NULL)),
    CHECK (expires_at <= created_at + INTERVAL '366 days'),
    CHECK (wake_service_id IS NULL OR 'wake' = ANY(can))
);
CREATE INDEX IF NOT EXISTS idx_connect_keys_organization ON connect_keys (organization_id);
CREATE INDEX IF NOT EXISTS idx_connect_keys_maker ON connect_keys (created_by) WHERE ended_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_connect_keys_wake ON connect_keys (wake_service_id) WHERE wake_asked_at IS NOT NULL;

-- Whether somebody decides about an organisation now, as middleware/rbac.js judges it (administers).
CREATE OR REPLACE FUNCTION runs_organisation(person VARCHAR, organisation VARCHAR) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (
        SELECT 1 FROM users u LEFT JOIN memberships m ON m.user_id = u.id AND m.organization_id = organisation
         WHERE u.id = person AND u.status = 'active'
           AND (u.role = 'super-admin' OR m.role IN ('owner', 'admin')
                OR (u.role = 'admin' AND (m.id IS NOT NULL OR COALESCE(u.organization_id, 'org-default') = organisation))))
$$;

-- A key ends with who made it, who may have kept a copy. Here, so that no writer can forget it, and in the same
-- transaction. It stays ended when the person comes back.
CREATE OR REPLACE FUNCTION end_connect_keys_of_maker() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
    person VARCHAR := CASE TG_TABLE_NAME WHEN 'users' THEN to_jsonb(OLD) ->> 'id' ELSE to_jsonb(OLD) ->> 'user_id' END;
    gone BOOLEAN := TG_TABLE_NAME = 'users' AND TG_OP = 'DELETE';
BEGIN
    UPDATE connect_keys SET ended_at = NOW(), ended_why = 'maker'
     WHERE created_by = person AND ended_at IS NULL AND (gone OR NOT runs_organisation(created_by, organization_id));
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;

DROP TRIGGER IF EXISTS connect_keys_member ON memberships;
CREATE TRIGGER connect_keys_member AFTER DELETE OR UPDATE OF role, user_id, organization_id ON memberships
    FOR EACH ROW EXECUTE FUNCTION end_connect_keys_of_maker();
DROP TRIGGER IF EXISTS connect_keys_account ON users;
CREATE TRIGGER connect_keys_account AFTER UPDATE OF status, role, organization_id ON users
    FOR EACH ROW EXECUTE FUNCTION end_connect_keys_of_maker();
DROP TRIGGER IF EXISTS connect_keys_account_gone ON users;
CREATE TRIGGER connect_keys_account_gone BEFORE DELETE ON users
    FOR EACH ROW EXECUTE FUNCTION end_connect_keys_of_maker();
