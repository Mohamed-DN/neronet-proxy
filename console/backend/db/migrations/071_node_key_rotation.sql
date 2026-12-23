-- A node replaces its key and stays the same node: same id, same address, same history (ADR 0046).
--
-- node_key_history remembers every key a node has given up. It has no foreign key on purpose: a retired key stays
-- refused after its node is gone, when revoked_keys (24 hours) has long forgotten it.
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS key_rotated_at TIMESTAMPTZ;
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS key_rotation_requested_at TIMESTAMPTZ;

-- NULL: keys are replaced only when an administrator asks. That is what every organisation starts with.
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS device_key_rotation_days INTEGER;
ALTER TABLE organizations DROP CONSTRAINT IF EXISTS organizations_device_key_rotation_check;
ALTER TABLE organizations ADD CONSTRAINT organizations_device_key_rotation_check
  CHECK (device_key_rotation_days IS NULL OR device_key_rotation_days BETWEEN 1 AND 3650);

CREATE TABLE IF NOT EXISTS node_key_history (
  public_key_hex TEXT PRIMARY KEY CHECK (public_key_hex ~ '^[0-9a-f]{64}$'),
  node_id TEXT NOT NULL,
  retired_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_node_key_history_node ON node_key_history (node_id);
