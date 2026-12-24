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

-- An address as a device reported it, or NULL when it is none: one bad report must not stop a query over all the others.
CREATE OR REPLACE FUNCTION address_or_null(said TEXT) RETURNS INET AS $$
BEGIN
    RETURN said::inet;
EXCEPTION WHEN invalid_text_representation THEN
    RETURN NULL;
END;
$$ LANGUAGE plpgsql IMMUTABLE;

-- Whether two devices are in the same home, by what they reported last: the relays see both at one public address. Over
-- IPv6 each has its own, in one network. NULL when it cannot be told, as without a relay outside.
CREATE OR REPLACE FUNCTION same_home(a JSONB, b JSONB) RETURNS BOOLEAN AS $$
    WITH seen AS (
        SELECT side, CASE family(ip) WHEN 4 THEN ip ELSE set_masklen(ip, 64)::cidr::inet END AS net
          FROM (SELECT side, address_or_null(e->>'ip_address') AS ip
                  FROM (VALUES (1, a), (2, b)) AS v(side, list),
                       jsonb_array_elements(CASE jsonb_typeof(list) WHEN 'array' THEN list ELSE '[]' END) AS e
                 WHERE (e->>'is_stun_discovered')::boolean) AS addresses
         WHERE NOT ip <<= ANY (ARRAY['10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12',
                                     '192.168.0.0/16', '::1/128', 'fc00::/7', 'fe80::/10']::inet[])
    )
    SELECT bool_or(x.net = y.net) FROM seen x JOIN seen y ON x.side = 1 AND y.side = 2 AND family(x.net) = family(y.net)
$$ LANGUAGE sql STABLE;

-- The device a home goes to when the one that carries it leaves: in the same home, able to carry it and heard of late, or
-- the best there is. None when all the others are known to be elsewhere, where the same addresses are somebody else's.
CREATE OR REPLACE FUNCTION next_home_carrier(service TEXT, leaving TEXT) RETURNS TEXT AS $$
    SELECT c.node_id
      FROM service_carriers c
      JOIN services s ON s.id = c.service_id
      JOIN nodes n ON n.id = c.node_id
      JOIN nodes l ON l.id = leaving
     WHERE c.service_id = service AND c.node_id <> leaving AND same_home(n.endpoints, l.endpoints) IS NOT FALSE
     ORDER BY same_home(n.endpoints, l.endpoints) IS NULL,
              NOT (n.lan_whole AND NOT n.is_quarantined
                   AND EXISTS (SELECT 1 FROM unnest(n.lan_networks) AS o WHERE s.lan_network <<= network(o::inet))),
              COALESCE(n.last_heartbeat < NOW() - INTERVAL '2 minutes', TRUE),
              c.created_at, c.node_id
     LIMIT 1
$$ LANGUAGE sql STABLE;

-- A device that is removed hands its networks to another one of the same home, or they would go with it.
CREATE OR REPLACE FUNCTION hand_on_home_networks() RETURNS TRIGGER AS $$
BEGIN
    UPDATE services s SET node_id = next_home_carrier(s.id, OLD.id)
     WHERE s.node_id = OLD.id AND s.lan_network IS NOT NULL AND next_home_carrier(s.id, OLD.id) IS NOT NULL;
    RETURN OLD;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS nodes_hand_on_home_networks ON nodes;
CREATE TRIGGER nodes_hand_on_home_networks BEFORE DELETE ON nodes
    FOR EACH ROW EXECUTE FUNCTION hand_on_home_networks();
