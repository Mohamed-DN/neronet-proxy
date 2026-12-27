-- ADR 0092: when the records of the domain were last looked at while a link runs (DoorCertificates.watchRecords).
ALTER TABLE door_certificates ADD COLUMN IF NOT EXISTS records_seen_at TIMESTAMPTZ;

-- The entrance leaves its organisation. As one that is no longer chosen (Links.chooseEntrance): its links end, and it is
-- blocked until an administrator unblocks it, whoever wrote the change.
CREATE OR REPLACE FUNCTION entrance_leaves() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    UPDATE organizations SET entrance_node_id = NULL WHERE entrance_node_id = OLD.id AND id IS DISTINCT FROM COALESCE(NEW.organization_id, 'org-default');
    IF FOUND THEN
        NEW.is_quarantined := TRUE;
        NEW.is_healthy := FALSE;
        NEW.quarantine_reason := 'it was the entrance for links';
    END IF;
    RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS nodes_entrance_leaves ON nodes;
CREATE TRIGGER nodes_entrance_leaves BEFORE UPDATE OF organization_id ON nodes
    FOR EACH ROW WHEN (OLD.organization_id IS DISTINCT FROM NEW.organization_id) EXECUTE FUNCTION entrance_leaves();
