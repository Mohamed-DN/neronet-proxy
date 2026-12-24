-- ADR 0062: every service has a name of its own in the mesh, in place of an address.

ALTER TABLE services ADD COLUMN IF NOT EXISTS dns_label VARCHAR(63);

-- The same rule as utils/meshNames.js slugLabel. A name another service or a device has gets a number, the oldest first.
-- A whole home network has none: its things do, under the name of the home.
DO $$
DECLARE
    r     RECORD;
    label TEXT;
    cand  TEXT;
    k     INT;
BEGIN
    FOR r IN SELECT id, organization_id, name FROM services
              WHERE dns_label IS NULL AND lan_network IS NULL ORDER BY created_at, id
    LOOP
        label := regexp_replace(lower(regexp_replace(normalize(r.name, NFD), '[\u0300-\u036f]', '', 'g')), '[^a-z0-9]+', '-', 'g');
        label := regexp_replace(left(regexp_replace(label, '(^-|-$)', '', 'g'), 63), '-$', '');
        IF label = '' THEN label := 'service'; END IF;
        k := 1;
        cand := label;
        WHILE cand IN ('wpad', 'isatap', 'localhost', 'local') OR cand ~ '^[0-9]+$'
           OR EXISTS (SELECT 1 FROM services s WHERE s.organization_id = r.organization_id AND s.dns_label = cand)
           OR EXISTS (SELECT 1 FROM nodes n WHERE COALESCE(n.organization_id, 'org-default') = r.organization_id
                         AND (split_part(lower(n.dns_name), '.', 1) = cand
                              OR trim(BOTH '-' FROM regexp_replace(lower(regexp_replace(normalize(COALESCE(n.name, ''), NFD),
                                      '[\u0300-\u036f]', '', 'g')), '[^a-z0-9]+', '-', 'g')) = cand))
        LOOP
            k := k + 1;
            cand := regexp_replace(left(label, 63 - length('-' || k)), '-$', '') || '-' || k;
        END LOOP;
        UPDATE services SET dns_label = cand WHERE id = r.id;
    END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_services_org_dns_label ON services (organization_id, dns_label);
ALTER TABLE services DROP CONSTRAINT IF EXISTS services_dns_label_check;
ALTER TABLE services ADD CONSTRAINT services_dns_label_check CHECK (dns_label IS NULL OR lan_network IS NULL);

-- The names under the ending an organisation had before go on working for a while. When the one it has now was chosen
-- says whether that one was in use at all, or put right a moment later.
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS search_domain_since TIMESTAMPTZ;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS old_search_domain VARCHAR(255);
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS old_search_domain_until TIMESTAMPTZ;

-- A name that is given up rests for a while: programs go on sending saved passwords to it, and the next service would
-- receive them. The same program on the same device may have it back at once.
CREATE TABLE IF NOT EXISTS resting_service_names (
    organization_id VARCHAR(64) NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    dns_label VARCHAR(63) NOT NULL,
    node_id VARCHAR(64) NOT NULL,
    protocol VARCHAR(8) NOT NULL,
    port INTEGER NOT NULL,
    until TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (organization_id, dns_label)
);
CREATE OR REPLACE FUNCTION rest_service_name() RETURNS TRIGGER AS $$
BEGIN
    -- The organisation itself may be going, and its services with it.
    IF OLD.dns_label IS NOT NULL AND EXISTS (SELECT 1 FROM organizations WHERE id = OLD.organization_id) THEN
        INSERT INTO resting_service_names (organization_id, dns_label, node_id, protocol, port, until)
        VALUES (OLD.organization_id, OLD.dns_label, OLD.node_id, OLD.protocol, OLD.port, NOW() + INTERVAL '30 days')
        ON CONFLICT (organization_id, dns_label) DO UPDATE
            SET node_id = EXCLUDED.node_id, protocol = EXCLUDED.protocol, port = EXCLUDED.port, until = EXCLUDED.until;
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS services_rest_name ON services;
CREATE TRIGGER services_rest_name AFTER DELETE ON services FOR EACH ROW EXECUTE FUNCTION rest_service_name();
DROP TRIGGER IF EXISTS services_rest_old_name ON services;
CREATE TRIGGER services_rest_old_name AFTER UPDATE OF dns_label ON services FOR EACH ROW
    WHEN (OLD.dns_label IS DISTINCT FROM NEW.dns_label) EXECUTE FUNCTION rest_service_name();
