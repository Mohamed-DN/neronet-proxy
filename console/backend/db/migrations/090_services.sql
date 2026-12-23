-- ADR 0053: services. Something that runs on a device, given a name, with the people who may use it.
--
-- For its port the list of a service decides, before the access rules (AclEngine.listRules turns it into rules).
-- Nobody on the list means nobody gets in.
CREATE TABLE IF NOT EXISTS services (
    id VARCHAR(64) PRIMARY KEY,
    organization_id VARCHAR(64) NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    node_id VARCHAR(64) NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    name VARCHAR(64) NOT NULL,
    description VARCHAR(300) NOT NULL DEFAULT '',
    kind VARCHAR(16) NOT NULL DEFAULT 'other'
        CHECK (kind IN ('web', 'web_secure', 'files_smb', 'files_nfs', 'desktop', 'ssh', 'other')),
    protocol VARCHAR(3) NOT NULL DEFAULT 'TCP' CHECK (protocol IN ('TCP', 'UDP')),
    port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
    -- Whether members who may not use it see its name and can ask. Off until an administrator says so.
    requestable BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- One list decides for a port, so a port has one service.
    UNIQUE (node_id, protocol, port)
);
-- Rules of the lists come before every access rule, with orders below 0. The console never accepted those for an access
-- rule; if one got there otherwise, all move up together, so that their order stays.
UPDATE acl_rules SET priority = LEAST(acl_rules.priority::bigint - lowest.priority, 2147483647)
  FROM (SELECT MIN(priority)::bigint AS priority FROM acl_rules) lowest WHERE lowest.priority < 0;
ALTER TABLE acl_rules DROP CONSTRAINT IF EXISTS acl_rules_priority_check;
ALTER TABLE acl_rules ADD CONSTRAINT acl_rules_priority_check CHECK (priority >= 0);

CREATE INDEX IF NOT EXISTS idx_services_organization ON services (organization_id);

CREATE TABLE IF NOT EXISTS service_grants (
    id VARCHAR(64) PRIMARY KEY,
    service_id VARCHAR(64) NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    subject VARCHAR(8) NOT NULL CHECK (subject IN ('user', 'device', 'everyone')),
    user_id VARCHAR(64) REFERENCES users(id) ON DELETE CASCADE,
    node_id VARCHAR(64) REFERENCES nodes(id) ON DELETE CASCADE,
    -- NULL: until somebody takes it away. The row is removed when the time is over.
    expires_at TIMESTAMPTZ,
    created_by VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK ((subject = 'user') = (user_id IS NOT NULL) AND (subject = 'device') = (node_id IS NOT NULL)),
    UNIQUE NULLS NOT DISTINCT (service_id, subject, user_id, node_id)
);
CREATE INDEX IF NOT EXISTS idx_service_grants_expiry ON service_grants (expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_service_grants_user ON service_grants (user_id) WHERE user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS service_requests (
    id VARCHAR(64) PRIMARY KEY,
    service_id VARCHAR(64) NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    minutes INTEGER NOT NULL CHECK (minutes BETWEEN 15 AND 43200),
    reason VARCHAR(300) NOT NULL DEFAULT '',
    status VARCHAR(8) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied')),
    decided_by VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
    decided_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_service_requests_one_pending
    ON service_requests (service_id, user_id) WHERE status = 'pending';

-- Whoever leaves an organisation leaves its services: a grant left behind would count again if the account ever came
-- back. In the database because memberships are removed from several places. The netmap version moves with the
-- membership itself (migration 065).
CREATE OR REPLACE FUNCTION drop_service_access_of_member() RETURNS trigger AS $$
BEGIN
    DELETE FROM service_grants g USING services s
     WHERE g.service_id = s.id AND s.organization_id = OLD.organization_id AND g.user_id = OLD.user_id;
    DELETE FROM service_requests r USING services s
     WHERE r.service_id = s.id AND s.organization_id = OLD.organization_id AND r.user_id = OLD.user_id;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_member_service_access ON memberships;
CREATE TRIGGER trg_member_service_access
    AFTER DELETE ON memberships
    FOR EACH ROW EXECUTE FUNCTION drop_service_access_of_member();
