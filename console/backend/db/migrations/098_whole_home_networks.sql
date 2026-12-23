-- ADR 0061: a whole home network, reached through a device beside it.

-- Whether whoever runs the device also lets it carry its networks whole. Naming them (096) is not enough.
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS lan_whole BOOLEAN NOT NULL DEFAULT FALSE;

-- With lan_network the service is no port of the device but everything in that network. node_id is the device that
-- carries it now, and mapped_network the range of the mesh that stands for it as long as the service lives.
ALTER TABLE services ALTER COLUMN port DROP NOT NULL;
ALTER TABLE services ADD COLUMN IF NOT EXISTS lan_network CIDR;
ALTER TABLE services ADD COLUMN IF NOT EXISTS mapped_network CIDR;
-- The things in it that have a name: [{"name": "nas", "host": "192.168.1.50"}].
ALTER TABLE services ADD COLUMN IF NOT EXISTS lan_names JSONB NOT NULL DEFAULT '[]';

ALTER TABLE services DROP CONSTRAINT IF EXISTS services_kind_check;
ALTER TABLE services ADD CONSTRAINT services_kind_check
    CHECK (kind IN ('web', 'web_secure', 'files_smb', 'files_nfs', 'desktop', 'ssh', 'printer', 'camera', 'network', 'other'));
ALTER TABLE services DROP CONSTRAINT IF EXISTS services_protocol_check;
ALTER TABLE services ADD CONSTRAINT services_protocol_check CHECK (protocol IN ('TCP', 'UDP', 'ALL'));
ALTER TABLE services DROP CONSTRAINT IF EXISTS services_network_check;
ALTER TABLE services ADD CONSTRAINT services_network_check
    CHECK ((kind = 'network') = (lan_network IS NOT NULL) AND (kind = 'network') = (mapped_network IS NOT NULL)
       AND (kind = 'network') = (port IS NULL) AND (kind = 'network') = (protocol = 'ALL')
       AND (kind <> 'network' OR lan_host IS NULL)
       AND (mapped_network IS NULL OR (mapped_network <<= '100.112.0.0/12' AND masklen(mapped_network) = masklen(lan_network))));
-- An address of the mesh leads to one home.
ALTER TABLE services DROP CONSTRAINT IF EXISTS services_mapped_network_excl;
ALTER TABLE services ADD CONSTRAINT services_mapped_network_excl
    EXCLUDE USING gist (mapped_network inet_ops WITH &&);

-- The devices of that home that can carry it. One does, and another takes over when it is gone.
CREATE TABLE IF NOT EXISTS service_carriers (
    service_id VARCHAR(64) NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    node_id VARCHAR(64) NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (service_id, node_id)
);
CREATE INDEX IF NOT EXISTS idx_service_carriers_node ON service_carriers (node_id);

-- A device that is removed hands its networks to another one of the same home, or they would go with it.
CREATE OR REPLACE FUNCTION hand_on_home_networks() RETURNS TRIGGER AS $$
BEGIN
    UPDATE services s SET node_id = (SELECT c.node_id FROM service_carriers c
                                      WHERE c.service_id = s.id AND c.node_id <> OLD.id
                                      ORDER BY c.created_at, c.node_id LIMIT 1)
     WHERE s.node_id = OLD.id AND s.lan_network IS NOT NULL
       AND EXISTS (SELECT 1 FROM service_carriers c WHERE c.service_id = s.id AND c.node_id <> OLD.id);
    RETURN OLD;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS nodes_hand_on_home_networks ON nodes;
CREATE TRIGGER nodes_hand_on_home_networks BEFORE DELETE ON nodes
    FOR EACH ROW EXECUTE FUNCTION hand_on_home_networks();
