-- ADR 0065: every service of one port has an address of its own in the mesh, from 100.127.0.0/16.

-- What was given up is not given out again for a while: programs go on sending saved passwords to it.
CREATE TABLE IF NOT EXISTS resting_service_addresses (
    address INET PRIMARY KEY,
    until TIMESTAMPTZ NOT NULL
);
-- Always the next one, so an address comes round again only after all the others.
CREATE SEQUENCE IF NOT EXISTS service_address_seq MINVALUE 1 MAXVALUE 65534 CYCLE;
ALTER TABLE services ADD COLUMN IF NOT EXISTS mesh_address INET;
CREATE UNIQUE INDEX IF NOT EXISTS idx_services_mesh_address ON services (mesh_address);

-- Null when none is left: such a service answers at its device's address, as all did before. A home network can have its
-- range here, and a device that was brought along its address.
CREATE OR REPLACE FUNCTION next_service_address() RETURNS INET AS $$
DECLARE
    candidate INET;
BEGIN
    DELETE FROM resting_service_addresses WHERE until <= NOW();
    FOR tries IN 1..65534 LOOP
        candidate := '100.127.0.0'::inet + nextval('service_address_seq');
        CONTINUE WHEN split_part(host(candidate), '.', 4) IN ('0', '255')
            OR EXISTS (SELECT 1 FROM services WHERE mesh_address = candidate)
            OR EXISTS (SELECT 1 FROM services WHERE mapped_network >>= candidate)
            OR EXISTS (SELECT 1 FROM resting_service_addresses WHERE address = candidate)
            OR EXISTS (SELECT 1 FROM nodes WHERE overlay_ipv4 = host(candidate));
        RETURN candidate;
    END LOOP;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION give_service_address() RETURNS TRIGGER AS $$
BEGIN
    IF NEW.lan_network IS NULL AND NEW.mesh_address IS NULL THEN
        NEW.mesh_address := next_service_address();
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS services_give_address ON services;
CREATE TRIGGER services_give_address BEFORE INSERT ON services FOR EACH ROW EXECUTE FUNCTION give_service_address();

CREATE OR REPLACE FUNCTION rest_service_address() RETURNS TRIGGER AS $$
BEGIN
    INSERT INTO resting_service_addresses (address, until) VALUES (OLD.mesh_address, NOW() + INTERVAL '30 days')
    ON CONFLICT (address) DO UPDATE SET until = EXCLUDED.until;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS services_rest_address ON services;
CREATE TRIGGER services_rest_address AFTER DELETE ON services FOR EACH ROW
    WHEN (OLD.mesh_address IS NOT NULL) EXECUTE FUNCTION rest_service_address();

DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN SELECT id FROM services WHERE mesh_address IS NULL AND lan_network IS NULL ORDER BY created_at, id LOOP
        UPDATE services SET mesh_address = next_service_address() WHERE id = r.id;
    END LOOP;
END $$;
