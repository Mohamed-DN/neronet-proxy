-- ADR 0082: groups of people and devices, in the lists of services and at either end of a rule.

CREATE TABLE IF NOT EXISTS access_groups (
    id VARCHAR(64) PRIMARY KEY,
    organization_id VARCHAR(64) NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name VARCHAR(64) NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    created_by VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- What uses a group, and what is in it, names it together with its organisation, so that no writer can mix two.
    UNIQUE (id, organization_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_access_groups_name ON access_groups (organization_id, LOWER(name));

-- A person stands for the devices that are theirs, judged when it is read (services/AccessGroups.js).
CREATE TABLE IF NOT EXISTS access_group_members (
    id VARCHAR(64) PRIMARY KEY,
    group_id VARCHAR(64) NOT NULL REFERENCES access_groups(id) ON DELETE CASCADE,
    user_id VARCHAR(64) REFERENCES users(id) ON DELETE CASCADE,
    node_id VARCHAR(64) REFERENCES nodes(id) ON DELETE CASCADE,
    added_by VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (num_nonnulls(user_id, node_id) = 1),
    UNIQUE NULLS NOT DISTINCT (group_id, user_id, node_id)
);
CREATE INDEX IF NOT EXISTS idx_access_group_members_user ON access_group_members (user_id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_access_group_members_node ON access_group_members (node_id) WHERE node_id IS NOT NULL;

-- Rules. NO ACTION: a group in use is not deleted, and with a whole organisation both go in one statement.
ALTER TABLE acl_rules
    ADD COLUMN IF NOT EXISTS source_group_id VARCHAR(64),
    ADD COLUMN IF NOT EXISTS destination_group_id VARCHAR(64);
ALTER TABLE acl_rules DROP CONSTRAINT IF EXISTS acl_rules_source_group_fkey;
ALTER TABLE acl_rules ADD CONSTRAINT acl_rules_source_group_fkey
    FOREIGN KEY (source_group_id, organization_id) REFERENCES access_groups (id, organization_id);
ALTER TABLE acl_rules DROP CONSTRAINT IF EXISTS acl_rules_destination_group_fkey;
ALTER TABLE acl_rules ADD CONSTRAINT acl_rules_destination_group_fkey
    FOREIGN KEY (destination_group_id, organization_id) REFERENCES access_groups (id, organization_id);
-- The range beside a group is what a program that knows no groups makes of it: it lets nobody in, or blocks everybody.
-- 100.64.0.0 is inside the overlay, and no device ever gets it (vipFromOffset). A rule of the whole platform names no group.
ALTER TABLE acl_rules DROP CONSTRAINT IF EXISTS acl_rules_group_range;
ALTER TABLE acl_rules ADD CONSTRAINT acl_rules_group_range CHECK (
    (organization_id IS NOT NULL OR (source_group_id IS NULL AND destination_group_id IS NULL))
    AND (source_group_id IS NULL
         OR source_cidr = CASE action WHEN 'ACCEPT' THEN '100.64.0.0/32' ELSE '0.0.0.0/0' END)
    AND (destination_group_id IS NULL
         OR destination_cidr = CASE action WHEN 'ACCEPT' THEN '100.64.0.0/32' ELSE '0.0.0.0/0' END)
);
CREATE INDEX IF NOT EXISTS idx_acl_rules_source_group ON acl_rules (source_group_id) WHERE source_group_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_acl_rules_destination_group ON acl_rules (destination_group_id)
    WHERE destination_group_id IS NOT NULL;

-- Services. The organisation stands beside the group for the two keys that tie group, service and organisation.
CREATE UNIQUE INDEX IF NOT EXISTS idx_services_with_organization ON services (id, organization_id);
ALTER TABLE service_grants
    ADD COLUMN IF NOT EXISTS group_id VARCHAR(64),
    ADD COLUMN IF NOT EXISTS group_organization_id VARCHAR(64);
ALTER TABLE service_grants DROP CONSTRAINT IF EXISTS service_grants_group_fkey;
ALTER TABLE service_grants ADD CONSTRAINT service_grants_group_fkey
    FOREIGN KEY (group_id, group_organization_id) REFERENCES access_groups (id, organization_id);
ALTER TABLE service_grants DROP CONSTRAINT IF EXISTS service_grants_group_service_fkey;
ALTER TABLE service_grants ADD CONSTRAINT service_grants_group_service_fkey
    FOREIGN KEY (service_id, group_organization_id) REFERENCES services (id, organization_id) ON DELETE CASCADE;
ALTER TABLE service_grants DROP CONSTRAINT IF EXISTS service_grants_subject_check;
ALTER TABLE service_grants ADD CONSTRAINT service_grants_subject_check
    CHECK (subject IN ('user', 'device', 'group', 'everyone'));
ALTER TABLE service_grants DROP CONSTRAINT IF EXISTS service_grants_check;
ALTER TABLE service_grants ADD CONSTRAINT service_grants_check CHECK (
    (subject = 'user') = (user_id IS NOT NULL) AND (subject = 'device') = (node_id IS NOT NULL)
    AND (subject = 'group') = (group_id IS NOT NULL) AND (group_id IS NULL) = (group_organization_id IS NULL)
);
ALTER TABLE service_grants DROP CONSTRAINT IF EXISTS service_grants_service_id_subject_user_id_node_id_key;
CREATE UNIQUE INDEX IF NOT EXISTS idx_service_grants_once
    ON service_grants (service_id, subject, user_id, node_id, group_id) NULLS NOT DISTINCT;
CREATE INDEX IF NOT EXISTS idx_service_grants_group ON service_grants (group_id) WHERE group_id IS NOT NULL;

-- Who is let in, with each group as the people and devices in it. Whoever decides reads this and not service_grants.
CREATE OR REPLACE VIEW service_admissions AS
SELECT id, service_id, subject, user_id, node_id, expires_at, NULL::varchar(64) AS group_id
  FROM service_grants WHERE subject <> 'group'
UNION ALL
SELECT g.id, g.service_id, CASE WHEN m.user_id IS NULL THEN 'device' ELSE 'user' END, m.user_id, m.node_id, g.expires_at, g.group_id
  FROM service_grants g JOIN access_group_members m ON m.group_id = g.group_id
 WHERE g.subject = 'group';

-- A member who leaves an organisation leaves its groups. Coming back does not bring an old place back.
CREATE OR REPLACE FUNCTION leave_groups_of_organization() RETURNS TRIGGER AS $$
BEGIN
    DELETE FROM access_group_members m USING access_groups g
     WHERE g.id = m.group_id AND g.organization_id = OLD.organization_id AND m.user_id = OLD.user_id;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_member_groups ON memberships;
CREATE TRIGGER trg_member_groups AFTER DELETE ON memberships
    FOR EACH ROW EXECUTE FUNCTION leave_groups_of_organization();

CREATE OR REPLACE FUNCTION node_leaves_groups_of_organization() RETURNS TRIGGER AS $$
BEGIN
    DELETE FROM access_group_members m USING access_groups g
     WHERE g.id = m.group_id AND m.node_id = NEW.id
       AND g.organization_id <> COALESCE(NEW.organization_id, 'org-default');
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_node_groups ON nodes;
CREATE TRIGGER trg_node_groups AFTER UPDATE OF organization_id ON nodes FOR EACH ROW
    WHEN (OLD.organization_id IS DISTINCT FROM NEW.organization_id)
    EXECUTE FUNCTION node_leaves_groups_of_organization();

-- Whoever moves a version inside a transaction holds both from then on, always in the same order. Without it a writer that
-- had moved the netmap alone would ask for the rules' version at the commit, while a change of a rule held that one and
-- waited for the netmap: PostgreSQL ends one of the two.
CREATE OR REPLACE FUNCTION hold_mesh_versions() RETURNS VOID AS $$
BEGIN
    PERFORM 1 FROM mesh_epochs WHERE name IN ('acl', 'netmap') ORDER BY name FOR UPDATE;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION bump_netmap_for_person() RETURNS TRIGGER AS $$
BEGIN
    PERFORM hold_mesh_versions();
    UPDATE mesh_epochs SET epoch = epoch + 1, updated_at = NOW() WHERE name = 'netmap';
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

-- Every way into and out of a group moves the version of the rules, whoever writes it. Deferred to the commit like
-- bump_netmap_for_person (065), so that a writer takes the rows of mesh_epochs last.
CREATE OR REPLACE FUNCTION bump_rules_for_groups() RETURNS TRIGGER AS $$
BEGIN
    IF TG_TABLE_NAME = 'access_group_members' OR EXISTS (SELECT 1 FROM access_group_members) THEN
        PERFORM hold_mesh_versions();
        UPDATE mesh_epochs SET epoch = epoch + 1, updated_at = NOW() WHERE name = 'acl';
        UPDATE mesh_epochs SET epoch = epoch + 1, updated_at = NOW() WHERE name = 'netmap';
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_a_groups_member ON access_group_members;
CREATE CONSTRAINT TRIGGER trg_a_groups_member AFTER INSERT OR UPDATE OR DELETE ON access_group_members
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_rules_for_groups();

DROP TRIGGER IF EXISTS trg_a_groups_node ON nodes;
CREATE CONSTRAINT TRIGGER trg_a_groups_node AFTER INSERT OR DELETE ON nodes
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_rules_for_groups();
DROP TRIGGER IF EXISTS trg_a_groups_node_change ON nodes;
CREATE CONSTRAINT TRIGGER trg_a_groups_node_change
    AFTER UPDATE OF user_id, person_user_id, overlay_ipv4, organization_id, compartment_id, is_quarantined ON nodes
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
    WHEN ((OLD.user_id, OLD.person_user_id, OLD.overlay_ipv4, OLD.organization_id, OLD.compartment_id, OLD.is_quarantined)
          IS DISTINCT FROM
          (NEW.user_id, NEW.person_user_id, NEW.overlay_ipv4, NEW.organization_id, NEW.compartment_id, NEW.is_quarantined))
    EXECUTE FUNCTION bump_rules_for_groups();

DROP TRIGGER IF EXISTS trg_a_groups_session ON app_sessions;
CREATE CONSTRAINT TRIGGER trg_a_groups_session AFTER INSERT OR DELETE ON app_sessions
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_rules_for_groups();
DROP TRIGGER IF EXISTS trg_a_groups_session_change ON app_sessions;
CREATE CONSTRAINT TRIGGER trg_a_groups_session_change AFTER UPDATE OF revoked_at, node_id, user_id ON app_sessions
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
    WHEN ((OLD.revoked_at, OLD.node_id, OLD.user_id) IS DISTINCT FROM (NEW.revoked_at, NEW.node_id, NEW.user_id))
    EXECUTE FUNCTION bump_rules_for_groups();

DROP TRIGGER IF EXISTS trg_a_groups_user ON users;
CREATE CONSTRAINT TRIGGER trg_a_groups_user AFTER UPDATE OF status, organization_id ON users
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
    WHEN ((OLD.status, OLD.organization_id) IS DISTINCT FROM (NEW.status, NEW.organization_id))
    EXECUTE FUNCTION bump_rules_for_groups();
DROP TRIGGER IF EXISTS trg_a_groups_membership ON memberships;
CREATE CONSTRAINT TRIGGER trg_a_groups_membership AFTER INSERT OR DELETE ON memberships
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_rules_for_groups();
