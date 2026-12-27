-- "Nobody uses this device", said by an administrator, holds against who signs in on it (services/DevicePersonService.js),
-- so choosing or taking back nobody changes who a device belongs to, also where no person is named before or after.
DROP TRIGGER IF EXISTS trg_node_nobody_netmap ON nodes;
CREATE CONSTRAINT TRIGGER trg_node_nobody_netmap
    AFTER UPDATE OF person_source, person_user_id ON nodes
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW WHEN (OLD.person_user_id IS NULL AND NEW.person_user_id IS NULL
                       AND (OLD.person_source IS NOT DISTINCT FROM 'assigned')
                           IS DISTINCT FROM (NEW.person_source IS NOT DISTINCT FROM 'assigned'))
    EXECUTE FUNCTION bump_netmap_for_person();

-- Until now such a device counted as whoever had signed in on it. It no longer does from this moment.
DO $$
DECLARE
    changed INTEGER;
BEGIN
    SELECT count(*) INTO changed FROM nodes n
     WHERE n.person_user_id IS NULL AND n.person_source = 'assigned'
       AND EXISTS (SELECT 1 FROM app_sessions s WHERE s.node_id = n.id AND s.revoked_at IS NULL);
    IF changed > 0 THEN
        UPDATE mesh_epochs SET epoch = epoch + 1, updated_at = NOW() WHERE name = 'netmap';
        RAISE WARNING '% device(s) that an administrator made nobody''s no longer count as whoever signed in on them. Their page, "Whose device it is", says so and changes it.', changed;
    END IF;
END $$;
