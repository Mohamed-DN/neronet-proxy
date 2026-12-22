-- The person behind a device, for a service on the mesh that has to know who is calling (NeroFS maps files
-- to people with it).
--
-- nodes.user_id is not that person. It is the account a node was enrolled under, and for a pre-auth key,
-- the enrolment token or a profile that is whoever prepared the enrolment, usually an administrator. A
-- service that took it for the caller would give an administrator's files to every device they set up. So a
-- device has a person only when the person signed in on it (app_sessions), or when an administrator says so
-- here. NULL, the default, means nobody has.
ALTER TABLE nodes
    ADD COLUMN IF NOT EXISTS person_user_id VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_nodes_person_user_id ON nodes(person_user_id) WHERE person_user_id IS NOT NULL;

-- Whatever changes the answer moves the netmap version, so that every node hears of it at once. In the
-- database because accounts, sessions and nodes are written from many places, and one that forgot would leave
-- a removed person's device recognised. Deferred to the commit, so that a writer takes the one row of
-- mesh_epochs after its own rows. Some writers bump it earlier than that and can still meet one here in a
-- deadlock: transactions that cut access are run again (utils/retryDeadlock.js).
CREATE OR REPLACE FUNCTION bump_netmap_for_person() RETURNS trigger AS $$
BEGIN
    UPDATE mesh_epochs SET epoch = epoch + 1, updated_at = NOW() WHERE name = 'netmap';
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_node_person_netmap ON nodes;
CREATE CONSTRAINT TRIGGER trg_node_person_netmap
    AFTER UPDATE OF person_user_id, role, profile_gateway_endpoint ON nodes
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW WHEN (OLD.person_user_id IS DISTINCT FROM NEW.person_user_id
                       -- What makes a device carry other machines' traffic.
                       OR OLD.role IS DISTINCT FROM NEW.role
                       OR OLD.profile_gateway_endpoint IS DISTINCT FROM NEW.profile_gateway_endpoint)
    EXECUTE FUNCTION bump_netmap_for_person();

DROP TRIGGER IF EXISTS trg_user_person_netmap ON users;
CREATE CONSTRAINT TRIGGER trg_user_person_netmap
    AFTER UPDATE OF status, organization_id ON users
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.organization_id IS DISTINCT FROM NEW.organization_id)
    EXECUTE FUNCTION bump_netmap_for_person();

DROP TRIGGER IF EXISTS trg_app_session_new_netmap ON app_sessions;
CREATE CONSTRAINT TRIGGER trg_app_session_new_netmap
    AFTER INSERT OR DELETE ON app_sessions
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION bump_netmap_for_person();

DROP TRIGGER IF EXISTS trg_app_session_end_netmap ON app_sessions;
CREATE CONSTRAINT TRIGGER trg_app_session_end_netmap
    AFTER UPDATE OF revoked_at, node_id, user_id ON app_sessions
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW WHEN (OLD.revoked_at IS DISTINCT FROM NEW.revoked_at
                       OR OLD.node_id IS DISTINCT FROM NEW.node_id
                       OR OLD.user_id IS DISTINCT FROM NEW.user_id)
    EXECUTE FUNCTION bump_netmap_for_person();

DROP TRIGGER IF EXISTS trg_membership_person_netmap ON memberships;
CREATE CONSTRAINT TRIGGER trg_membership_person_netmap
    AFTER INSERT OR DELETE ON memberships
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION bump_netmap_for_person();
