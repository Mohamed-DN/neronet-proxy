-- Who said whose device it is: 'assigned', an administrator, or 'declared', whoever added it with a store app and
-- said that only they use it. An administrator's word wins, also when it is "nobody" (assigned, and no person), so it
-- must be told apart from nobody having said anything (NULL).
ALTER TABLE nodes
    ADD COLUMN IF NOT EXISTS person_source VARCHAR(8) CHECK (person_source IN ('assigned', 'declared'));

UPDATE nodes SET person_source = 'assigned' WHERE person_user_id IS NOT NULL AND person_source IS NULL;

-- Nodes are told the source with the person; trg_node_person_netmap covers a change of person.
DROP TRIGGER IF EXISTS trg_node_person_source_netmap ON nodes;
CREATE CONSTRAINT TRIGGER trg_node_person_source_netmap
    AFTER UPDATE OF person_source ON nodes
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW WHEN (OLD.person_source IS DISTINCT FROM NEW.person_source
                       AND NEW.person_user_id IS NOT NULL
                       AND OLD.person_user_id IS NOT DISTINCT FROM NEW.person_user_id)
    EXECUTE FUNCTION bump_netmap_for_person();
