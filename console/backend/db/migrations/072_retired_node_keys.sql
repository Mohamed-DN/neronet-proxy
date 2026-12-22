-- A key a node has given up never comes back, by any path that writes a node: the console adds devices too, and
-- revoked_keys forgets after a day. The error is the one of a key in use, which callers already handle.
CREATE OR REPLACE FUNCTION refuse_retired_node_key() RETURNS TRIGGER AS $$
DECLARE
  key_hex TEXT := CASE
    WHEN NEW.public_key ~* '^[0-9a-f]{64}$' THEN lower(NEW.public_key)
    WHEN NEW.public_key ~ '^[A-Za-z0-9+/]{43}=$' THEN encode(decode(NEW.public_key, 'base64'), 'hex')
  END;
BEGIN
  IF key_hex IS NOT NULL AND EXISTS (SELECT 1 FROM node_key_history WHERE public_key_hex = key_hex) THEN
    RAISE EXCEPTION 'this public key was replaced and cannot be used again'
      USING ERRCODE = 'unique_violation', CONSTRAINT = 'nodes_public_key_retired';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_nodes_retired_key ON nodes;
CREATE TRIGGER trg_nodes_retired_key
  BEFORE INSERT OR UPDATE OF public_key ON nodes
  FOR EACH ROW EXECUTE FUNCTION refuse_retired_node_key();

-- When the organisation chose the age it has: a key is overdue from then at the earliest, so that switching
-- rotation on spreads an old fleet over a day instead of cutting every tunnel at once.
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS device_key_rotation_since TIMESTAMPTZ;
