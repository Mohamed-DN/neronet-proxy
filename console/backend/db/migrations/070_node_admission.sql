-- Admission of devices that join with a pre-auth key: a person approves them, and their key can expire.
--
-- nodes.admission_hold is why a node is not (or no longer) admitted; NULL is an admitted node, which every
-- node that exists when this runs is. Existing nodes also get no expiry, so an update changes nothing for them.
--
-- A held node is quarantined for as long as it is held. The trigger below keeps that true whatever writes the
-- row, so every query that already leaves quarantined nodes out leaves held ones out, and no route that lifts a
-- quarantine admits a device by accident. The reason 'admission:<hold>' marks a quarantine that exists only
-- because of the hold; a quarantine an administrator or the risk engine put on top keeps its own reason and
-- outlives the approval.
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS admission_hold TEXT;
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS admission_changed_by TEXT;
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS admission_changed_at TIMESTAMPTZ;
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS key_expires_at TIMESTAMPTZ;
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS key_auto_renew BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS key_lifetime_days INTEGER;

ALTER TABLE nodes DROP CONSTRAINT IF EXISTS nodes_admission_hold_check;
ALTER TABLE nodes ADD CONSTRAINT nodes_admission_hold_check
  CHECK (admission_hold IS NULL OR admission_hold IN ('pending_approval', 'key_expired', 'rejected'));
ALTER TABLE nodes DROP CONSTRAINT IF EXISTS nodes_key_lifetime_check;
ALTER TABLE nodes ADD CONSTRAINT nodes_key_lifetime_check
  CHECK (key_lifetime_days IS NULL OR key_lifetime_days BETWEEN 1 AND 3650);

CREATE INDEX IF NOT EXISTS idx_nodes_admission_hold ON nodes (organization_id) WHERE admission_hold IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_nodes_key_expires_at ON nodes (key_expires_at) WHERE key_expires_at IS NOT NULL;

-- A key made before this migration was not made to skip an approval that did not exist.
ALTER TABLE preauth_keys ADD COLUMN IF NOT EXISTS pre_approved BOOLEAN NOT NULL DEFAULT FALSE;

-- What an organisation asks of devices that join from now on. device_key_lifetime_days NULL: keys do not expire.
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS require_device_approval BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS device_key_lifetime_days INTEGER DEFAULT 180;
ALTER TABLE organizations DROP CONSTRAINT IF EXISTS organizations_device_key_lifetime_check;
ALTER TABLE organizations ADD CONSTRAINT organizations_device_key_lifetime_check
  CHECK (device_key_lifetime_days IS NULL OR device_key_lifetime_days BETWEEN 1 AND 3650);

CREATE OR REPLACE FUNCTION enforce_admission_hold() RETURNS TRIGGER AS $$
DECLARE
  was_marked BOOLEAN := FALSE;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.admission_hold IS NOT NULL THEN
    was_marked := NEW.quarantine_reason IS NOT DISTINCT FROM 'admission:' || OLD.admission_hold;
  END IF;

  IF NEW.admission_hold IS NOT NULL THEN
    IF NEW.is_quarantined IS NOT TRUE OR was_marked THEN
      NEW.is_quarantined := TRUE;
      NEW.quarantine_reason := 'admission:' || NEW.admission_hold;
    END IF;
  ELSIF was_marked THEN
    NEW.is_quarantined := FALSE;
    NEW.quarantine_reason := NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_nodes_admission_hold ON nodes;
CREATE TRIGGER trg_nodes_admission_hold
  BEFORE INSERT OR UPDATE ON nodes
  FOR EACH ROW EXECUTE FUNCTION enforce_admission_hold();
