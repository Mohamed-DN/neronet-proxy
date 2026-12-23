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

-- A program from before this column names a person without a source. That counts as an administrator's word, also where
-- it only removes the person of a member who left: the device then belongs to nobody until an administrator says so.
-- Where the database itself removes a deleted account, nothing is left behind.
CREATE OR REPLACE FUNCTION source_of_named_person() RETURNS trigger AS $$
BEGIN
    IF NEW.person_user_id IS NULL AND OLD.person_source = 'declared'
       AND NOT EXISTS (SELECT 1 FROM users WHERE id = OLD.person_user_id) THEN
        NEW.person_source := NULL;
    ELSE
        NEW.person_source := 'assigned';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_node_person_source ON nodes;
CREATE TRIGGER trg_node_person_source
    BEFORE UPDATE OF person_user_id ON nodes
    FOR EACH ROW WHEN (OLD.person_user_id IS DISTINCT FROM NEW.person_user_id
                       AND OLD.person_source IS NOT DISTINCT FROM NEW.person_source)
    EXECUTE FUNCTION source_of_named_person();
