-- ADR 0089: a group that is filled from NeroID. Who is in it stands in a table of its own: a release before this one finds
-- the group empty and opens nothing.
ALTER TABLE access_groups ADD COLUMN IF NOT EXISTS provider_group VARCHAR(255);
CREATE UNIQUE INDEX IF NOT EXISTS idx_access_groups_provider_group ON access_groups (organization_id, provider_group)
    WHERE provider_group IS NOT NULL;

-- What the provider last said of a person and a group, and when it said so by its own clock. A "no" is kept too: an older
-- "yes" does not count after it.
CREATE TABLE IF NOT EXISTS provider_group_people (
    group_id VARCHAR(64) NOT NULL REFERENCES access_groups(id) ON DELETE CASCADE,
    user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    config_id VARCHAR(64) NOT NULL REFERENCES organization_oidc_configs(id) ON DELETE CASCADE,
    inside BOOLEAN NOT NULL,
    said_at BIGINT NOT NULL,
    PRIMARY KEY (group_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_provider_group_people_user ON provider_group_people (user_id);

ALTER TABLE organization_oidc_configs
    ADD COLUMN IF NOT EXISTS groups_asked_at TIMESTAMPTZ,
    -- The last whole answer: when it came, by the clock of this server, and when it was made, by that of the provider.
    ADD COLUMN IF NOT EXISTS groups_answered_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS groups_said_at BIGINT,
    -- What the nodes were last told: whether that answer is young enough for the groups to count.
    ADD COLUMN IF NOT EXISTS groups_count BOOLEAN NOT NULL DEFAULT FALSE;

-- Everybody in every group. Whoever asks who is in a group reads this. A day without an answer closes the groups from the
-- provider until the next one.
CREATE OR REPLACE VIEW access_group_everybody AS
SELECT m.id, m.group_id, m.user_id, m.node_id
  FROM access_group_members m JOIN access_groups g ON g.id = m.group_id
 WHERE g.provider_group IS NULL
UNION ALL
SELECT ('agp-' || md5(p.group_id || '/' || p.user_id))::varchar(64), p.group_id, p.user_id, NULL::varchar(64)
  FROM provider_group_people p
  JOIN access_groups g ON g.id = p.group_id AND g.provider_group IS NOT NULL
  JOIN organization_oidc_configs c ON c.id = p.config_id AND c.organization_id = g.organization_id
 WHERE p.inside AND c.enabled AND c.strict AND c.groups_answered_at > NOW() - INTERVAL '24 hours';

CREATE OR REPLACE VIEW service_admissions AS
SELECT id, service_id, subject, user_id, node_id, expires_at, NULL::varchar(64) AS group_id
  FROM service_grants WHERE subject <> 'group'
UNION ALL
SELECT g.id, g.service_id, CASE WHEN m.user_id IS NULL THEN 'device' ELSE 'user' END, m.user_id, m.node_id, g.expires_at, g.group_id
  FROM service_grants g JOIN access_group_everybody m ON m.group_id = g.group_id
 WHERE g.subject = 'group';

-- Whoever is disconnected, leaves or works elsewhere is out, and so is everybody when the shared sign-in is turned off.
CREATE OR REPLACE FUNCTION leave_provider_groups() RETURNS TRIGGER AS $$
BEGIN
    IF TG_TABLE_NAME = 'users' THEN
        DELETE FROM provider_group_people WHERE user_id = NEW.id;
    ELSIF TG_TABLE_NAME = 'memberships' THEN
        DELETE FROM provider_group_people p USING access_groups g
         WHERE g.id = p.group_id AND g.organization_id = OLD.organization_id AND p.user_id = OLD.user_id;
    ELSE
        DELETE FROM provider_group_people WHERE config_id = NEW.id;
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_user_provider_groups ON users;
CREATE TRIGGER trg_user_provider_groups AFTER UPDATE OF oidc_sub, oidc_idp_id, organization_id ON users FOR EACH ROW
    WHEN ((OLD.oidc_sub, OLD.oidc_idp_id, OLD.organization_id) IS DISTINCT FROM (NEW.oidc_sub, NEW.oidc_idp_id, NEW.organization_id))
    EXECUTE FUNCTION leave_provider_groups();
DROP TRIGGER IF EXISTS trg_member_provider_groups ON memberships;
CREATE TRIGGER trg_member_provider_groups AFTER DELETE ON memberships
    FOR EACH ROW EXECUTE FUNCTION leave_provider_groups();
DROP TRIGGER IF EXISTS trg_config_provider_groups ON organization_oidc_configs;
CREATE TRIGGER trg_config_provider_groups AFTER UPDATE OF enabled ON organization_oidc_configs FOR EACH ROW
    WHEN (OLD.enabled AND NOT NEW.enabled) EXECUTE FUNCTION leave_provider_groups();

-- As for every other way into and out of a group (migrations 130 and 140).
CREATE OR REPLACE FUNCTION bump_rules_for_groups() RETURNS TRIGGER AS $$
BEGIN
    IF TG_TABLE_NAME IN ('access_group_members', 'own_devices', 'provider_group_people')
       OR EXISTS (SELECT 1 FROM access_group_members) OR EXISTS (SELECT 1 FROM own_devices)
       OR EXISTS (SELECT 1 FROM provider_group_people WHERE inside) THEN
        PERFORM hold_mesh_versions();
        UPDATE mesh_epochs SET epoch = epoch + 1, updated_at = NOW() WHERE name = 'acl';
        UPDATE mesh_epochs SET epoch = epoch + 1, updated_at = NOW() WHERE name = 'netmap';
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_a_provider_group_in ON provider_group_people;
CREATE CONSTRAINT TRIGGER trg_a_provider_group_in AFTER INSERT ON provider_group_people
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.inside) EXECUTE FUNCTION bump_rules_for_groups();
DROP TRIGGER IF EXISTS trg_a_provider_group_change ON provider_group_people;
CREATE CONSTRAINT TRIGGER trg_a_provider_group_change AFTER UPDATE OF inside ON provider_group_people
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.inside IS DISTINCT FROM NEW.inside)
    EXECUTE FUNCTION bump_rules_for_groups();
DROP TRIGGER IF EXISTS trg_a_provider_group_out ON provider_group_people;
CREATE CONSTRAINT TRIGGER trg_a_provider_group_out AFTER DELETE ON provider_group_people
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.inside) EXECUTE FUNCTION bump_rules_for_groups();
