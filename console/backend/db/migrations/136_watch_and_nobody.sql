-- A network that is hidden is named to nobody, so none of its devices goes on as the watch (ADR 0085).
CREATE OR REPLACE FUNCTION end_hidden_server_watch() RETURNS TRIGGER AS $$
BEGIN
    UPDATE server_watch w SET ended_at = NOW() FROM nodes n
     WHERE n.id = w.node_id AND w.ended_at IS NULL
       AND COALESCE(n.compartment_id, 'cmp-' || COALESCE(n.organization_id, 'org-default')) = NEW.id;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS compartments_end_server_watch ON compartments;
CREATE TRIGGER compartments_end_server_watch AFTER UPDATE OF is_hidden ON compartments FOR EACH ROW
    WHEN (NEW.is_hidden AND OLD.is_hidden IS DISTINCT FROM TRUE) EXECUTE FUNCTION end_hidden_server_watch();

-- "Nobody" decides who is in a group too, so it moves the version of the rules like a change of the person (130). A device
-- that asks by that version alone would otherwise hear that nothing is new.
DROP TRIGGER IF EXISTS trg_a_groups_node_change ON nodes;
CREATE CONSTRAINT TRIGGER trg_a_groups_node_change
    AFTER UPDATE OF user_id, person_user_id, person_source, overlay_ipv4, organization_id, compartment_id, is_quarantined ON nodes
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
    WHEN ((OLD.user_id, OLD.person_user_id, OLD.overlay_ipv4, OLD.organization_id, OLD.compartment_id, OLD.is_quarantined,
           OLD.person_user_id IS NULL AND OLD.person_source IS NOT DISTINCT FROM 'assigned')
          IS DISTINCT FROM
          (NEW.user_id, NEW.person_user_id, NEW.overlay_ipv4, NEW.organization_id, NEW.compartment_id, NEW.is_quarantined,
           NEW.person_user_id IS NULL AND NEW.person_source IS NOT DISTINCT FROM 'assigned'))
    EXECUTE FUNCTION bump_rules_for_groups();

-- 135 moved the version of the network alone for the devices it changed.
UPDATE mesh_epochs SET epoch = epoch + 1, updated_at = NOW()
 WHERE name = 'acl' AND EXISTS (SELECT 1 FROM access_group_members)
   AND EXISTS (SELECT 1 FROM nodes n JOIN app_sessions s ON s.node_id = n.id AND s.revoked_at IS NULL
                WHERE n.person_user_id IS NULL AND n.person_source = 'assigned');
