-- ADR 0088: the devices of one person reach each other, where an organisation wants that.
-- In a column of its own and not as a third default policy: a release before this one goes on with "deny" and closes.
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS own_devices VARCHAR(8) NOT NULL DEFAULT 'off';
ALTER TABLE organizations DROP CONSTRAINT IF EXISTS organizations_own_devices_check;
ALTER TABLE organizations ADD CONSTRAINT organizations_own_devices_check CHECK (own_devices IN ('off', 'person', 'admin'));

-- A device that takes part: somebody confirmed it, for this person and this key.
CREATE TABLE IF NOT EXISTS own_devices (
    node_id VARCHAR(64) PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
    user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    -- 64 hex digits, whatever form nodes.public_key has.
    public_key_hex VARCHAR(64) NOT NULL,
    by_administrator BOOLEAN NOT NULL,
    confirmed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS own_devices_user ON own_devices (user_id);

-- Another person, nobody or another organisation ends it, and coming back does not bring it back.
CREATE OR REPLACE FUNCTION end_own_device() RETURNS TRIGGER AS $$
BEGIN
    DELETE FROM own_devices WHERE node_id = NEW.id;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_node_own_device ON nodes;
CREATE TRIGGER trg_node_own_device AFTER UPDATE OF person_user_id, person_source, user_id, organization_id ON nodes FOR EACH ROW
    WHEN ((OLD.person_user_id, OLD.organization_id) IS DISTINCT FROM (NEW.person_user_id, NEW.organization_id)
          OR (NEW.person_user_id IS NULL AND NEW.person_source IS DISTINCT FROM OLD.person_source))
    EXECUTE FUNCTION end_own_device();

-- So does anybody else who signs in on it, and an app that was revoked for good. A session that only ran out does not:
-- the device is out of the network until its person signs in again.
CREATE OR REPLACE FUNCTION end_own_device_by_session() RETURNS TRIGGER AS $$
BEGIN
    DELETE FROM own_devices WHERE node_id = NEW.node_id
       AND (CASE WHEN NEW.revoked_at IS NULL THEN user_id <> NEW.user_id ELSE user_id = NEW.user_id AND NEW.banned
            AND NEW.revoked_reason IS DISTINCT FROM 'superseded' END);
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_session_own_device ON app_sessions;
CREATE TRIGGER trg_session_own_device AFTER INSERT OR UPDATE OF revoked_at, banned, node_id, user_id ON app_sessions
    FOR EACH ROW EXECUTE FUNCTION end_own_device_by_session();

-- Whatever changes who takes part, or what a device may do as one, moves the version of the rules like a change of a group.
CREATE OR REPLACE FUNCTION bump_rules_for_groups() RETURNS TRIGGER AS $$
BEGIN
    IF TG_TABLE_NAME IN ('access_group_members', 'own_devices') OR EXISTS (SELECT 1 FROM access_group_members)
       OR EXISTS (SELECT 1 FROM own_devices) THEN
        PERFORM hold_mesh_versions();
        UPDATE mesh_epochs SET epoch = epoch + 1, updated_at = NOW() WHERE name = 'acl';
        UPDATE mesh_epochs SET epoch = epoch + 1, updated_at = NOW() WHERE name = 'netmap';
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_a_own_device ON own_devices;
CREATE CONSTRAINT TRIGGER trg_a_own_device AFTER INSERT OR UPDATE OR DELETE ON own_devices
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_rules_for_groups();
DROP TRIGGER IF EXISTS trg_a_own_device_node ON nodes;
CREATE CONSTRAINT TRIGGER trg_a_own_device_node
    AFTER UPDATE OF public_key, role, profile_gateway_endpoint, lan_networks, admission_hold ON nodes
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
    WHEN ((OLD.public_key, OLD.role, OLD.profile_gateway_endpoint, OLD.lan_networks, OLD.admission_hold)
          IS DISTINCT FROM (NEW.public_key, NEW.role, NEW.profile_gateway_endpoint, NEW.lan_networks, NEW.admission_hold))
    EXECUTE FUNCTION bump_rules_for_groups();
DROP TRIGGER IF EXISTS trg_a_own_device_route ON network_routes;
CREATE CONSTRAINT TRIGGER trg_a_own_device_route AFTER INSERT OR UPDATE OR DELETE ON network_routes
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_rules_for_groups();
