-- Who is told that a key was revoked (services/RevocationEngine.js). Written with the revocation, because the device and its
-- group may be gone a moment later. A row without an organisation, also one that an older server writes, is told to every
-- device until it expires; one with an organisation and no list, to all devices of that organisation.
ALTER TABLE revoked_keys ADD COLUMN IF NOT EXISTS organization_id VARCHAR(64);
ALTER TABLE revoked_keys ADD COLUMN IF NOT EXISTS known_to TEXT[];

-- What a device could reach until a moment ago, since a tunnel may outlast the change: the id of a group or of its exit,
-- 'all' when every device could have its key, and 'gateway' when it could have the key of every device.
CREATE TABLE IF NOT EXISTS knew_before (
    node_id VARCHAR(64) NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    knew VARCHAR(64) NOT NULL,
    until TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (node_id, knew)
);

CREATE OR REPLACE FUNCTION remember_what_it_knew() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
    old_group VARCHAR(64);
BEGIN
    IF TG_TABLE_NAME = 'nodes' THEN
        old_group := COALESCE(OLD.compartment_id, 'cmp-' || COALESCE(OLD.organization_id, 'org-default'));
        INSERT INTO knew_before (node_id, knew)
        SELECT OLD.id, k.knew FROM (
            SELECT old_group WHERE OLD.compartment_id IS DISTINCT FROM NEW.compartment_id
            UNION SELECT 'all' WHERE OLD.compartment_id IS DISTINCT FROM NEW.compartment_id
                AND NOT EXISTS (SELECT 1 FROM compartments WHERE id = old_group AND is_hidden)
                AND NOT EXISTS (SELECT 1 FROM hidden_gone WHERE id = old_group)
            UNION SELECT OLD.exit_node_id WHERE OLD.exit_node_id IS DISTINCT FROM NEW.exit_node_id
            UNION SELECT unnest(ARRAY['all', 'gateway'])
                WHERE OLD.profile_gateway_endpoint IS NOT NULL AND NEW.profile_gateway_endpoint IS NULL
        ) k(knew) WHERE k.knew IS NOT NULL AND EXISTS (SELECT 1 FROM nodes WHERE id = OLD.id)
        ON CONFLICT (node_id, knew) DO UPDATE SET until = NOW();
    ELSIF TG_TABLE_NAME = 'compartments' THEN
        INSERT INTO knew_before (node_id, knew)
        SELECT id, 'all' FROM nodes
         WHERE COALESCE(compartment_id, 'cmp-' || COALESCE(organization_id, 'org-default')) = NEW.id
        ON CONFLICT (node_id, knew) DO UPDATE SET until = NOW();
    ELSE
        INSERT INTO knew_before (node_id, knew)
        SELECT n.id, own.linked FROM (VALUES (OLD.src_compartment_id, OLD.dst_compartment_id),
                                             (OLD.dst_compartment_id, OLD.src_compartment_id)) own(id, linked)
          JOIN nodes n ON COALESCE(n.compartment_id, 'cmp-' || COALESCE(n.organization_id, 'org-default')) = own.id
         WHERE EXISTS (SELECT 1 FROM compartments WHERE id IN (own.id, own.linked) AND is_hidden)
        ON CONFLICT (node_id, knew) DO UPDATE SET until = NOW();
    END IF;
    DELETE FROM knew_before WHERE until < NOW() - INTERVAL '30 days';
    RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS nodes_knew_before ON nodes;
CREATE TRIGGER nodes_knew_before AFTER UPDATE OF compartment_id, exit_node_id, profile_gateway_endpoint ON nodes FOR EACH ROW
    WHEN (OLD.compartment_id IS DISTINCT FROM NEW.compartment_id OR OLD.exit_node_id IS DISTINCT FROM NEW.exit_node_id
          OR (OLD.profile_gateway_endpoint IS NOT NULL AND NEW.profile_gateway_endpoint IS NULL))
    EXECUTE FUNCTION remember_what_it_knew();
DROP TRIGGER IF EXISTS compartments_knew_before ON compartments;
CREATE TRIGGER compartments_knew_before AFTER UPDATE OF is_hidden ON compartments FOR EACH ROW
    WHEN (NEW.is_hidden AND NOT OLD.is_hidden) EXECUTE FUNCTION remember_what_it_knew();
DROP TRIGGER IF EXISTS compartment_peerings_knew_before ON compartment_peerings;
CREATE TRIGGER compartment_peerings_knew_before AFTER DELETE ON compartment_peerings FOR EACH ROW
    EXECUTE FUNCTION remember_what_it_knew();
