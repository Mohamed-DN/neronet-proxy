-- The ids of what was deleted while it was hidden, so that the log can still tell which of its entries are about it
-- (services/AuditNames.js). Nothing else of them is kept, and the entries themselves stay as they were written.
CREATE TABLE IF NOT EXISTS hidden_gone (
    id VARCHAR(255) PRIMARY KEY
);

CREATE OR REPLACE FUNCTION remember_hidden() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF TG_TABLE_NAME = 'nodes' THEN
        -- What runs on it goes with it, and could not say any more where it ran.
        INSERT INTO hidden_gone (id)
        SELECT gone.id FROM compartments h,
               LATERAL (SELECT OLD.id UNION SELECT s.id FROM services s WHERE s.node_id = OLD.id) gone
         WHERE h.is_hidden AND h.id = COALESCE(OLD.compartment_id, 'cmp-' || COALESCE(OLD.organization_id, 'org-default'))
        ON CONFLICT DO NOTHING;
    ELSIF TG_TABLE_NAME = 'services' THEN
        INSERT INTO hidden_gone (id)
        SELECT OLD.id FROM nodes n
          JOIN compartments h ON h.id = COALESCE(n.compartment_id, 'cmp-' || COALESCE(n.organization_id, 'org-default'))
         WHERE n.id = OLD.node_id AND h.is_hidden
        ON CONFLICT DO NOTHING;
    ELSE
        INSERT INTO hidden_gone (id) SELECT OLD.id WHERE OLD.is_hidden ON CONFLICT DO NOTHING;
    END IF;
    RETURN OLD;
END $$;

DROP TRIGGER IF EXISTS nodes_remember_hidden ON nodes;
CREATE TRIGGER nodes_remember_hidden BEFORE DELETE ON nodes FOR EACH ROW EXECUTE FUNCTION remember_hidden();
DROP TRIGGER IF EXISTS services_remember_hidden ON services;
CREATE TRIGGER services_remember_hidden BEFORE DELETE ON services FOR EACH ROW EXECUTE FUNCTION remember_hidden();
DROP TRIGGER IF EXISTS compartments_remember_hidden ON compartments;
CREATE TRIGGER compartments_remember_hidden BEFORE DELETE ON compartments FOR EACH ROW EXECUTE FUNCTION remember_hidden();
