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

-- ADR 0095: a device that is deleted while it is hidden leaves no alert behind. AlertLog.keep forgets those of hidden devices, and
-- could not tell any more that this one was.
CREATE OR REPLACE FUNCTION forget_alerts_of_hidden() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM alert_log WHERE node_id = OLD.id AND EXISTS (
        SELECT 1 FROM compartments h WHERE h.is_hidden
           AND h.id = COALESCE(OLD.compartment_id, 'cmp-' || COALESCE(OLD.organization_id, 'org-default')));
    RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS nodes_alerts_of_hidden ON nodes;
CREATE TRIGGER nodes_alerts_of_hidden BEFORE DELETE ON nodes FOR EACH ROW EXECUTE FUNCTION forget_alerts_of_hidden();
