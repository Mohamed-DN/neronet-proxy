-- The keys of devices that were removed. revoked_keys is what the other devices are sent, so it forgets after a day;
-- without this a removed device came back the day after with the enrolment secret it was first given. It may still
-- come back, with an enrolment key made after its removal: somebody then decided it.
CREATE TABLE IF NOT EXISTS removed_node_keys (
    public_key_hex VARCHAR(64) PRIMARY KEY,
    node_id VARCHAR(64),
    removed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- A trigger, so that it holds for every way a device is removed, also with its owner or organisation.
CREATE OR REPLACE FUNCTION remember_removed_node_key() RETURNS TRIGGER AS $$
DECLARE
  key_hex TEXT := CASE
    WHEN OLD.public_key ~* '^[0-9a-f]{64}$' THEN lower(OLD.public_key)
    WHEN OLD.public_key ~ '^[A-Za-z0-9+/]{43}=$' THEN encode(decode(OLD.public_key, 'base64'), 'hex')
  END;
BEGIN
  IF key_hex IS NOT NULL THEN
    INSERT INTO removed_node_keys (public_key_hex, node_id) VALUES (key_hex, OLD.id)
      ON CONFLICT (public_key_hex) DO UPDATE SET node_id = EXCLUDED.node_id, removed_at = NOW();
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_nodes_removed_key ON nodes;
CREATE TRIGGER trg_nodes_removed_key AFTER DELETE ON nodes
  FOR EACH ROW EXECUTE FUNCTION remember_removed_node_key();

INSERT INTO removed_node_keys (public_key_hex, node_id, removed_at)
SELECT public_key_hex, node_id, revoked_at FROM revoked_keys r
 WHERE reason NOT LIKE 'quarantine:%' AND reason NOT LIKE 'app_suspended:%'
   AND NOT EXISTS (SELECT 1 FROM nodes n WHERE n.id = r.node_id)
ON CONFLICT (public_key_hex) DO NOTHING;
