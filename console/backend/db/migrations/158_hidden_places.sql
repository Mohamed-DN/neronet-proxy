-- A hidden group belongs to the opening passwords for which it was opened (ADR 0098, services/HiddenGroups.js).
ALTER TABLE users ADD COLUMN IF NOT EXISTS hidden_place UUID;
ALTER TABLE users ADD COLUMN IF NOT EXISTS hidden_place_since TIMESTAMPTZ;

-- Without a key to the group: the log still has to know whose it was once it is gone.
CREATE TABLE IF NOT EXISTS hidden_openings (
    compartment_id VARCHAR(64) NOT NULL,
    place UUID NOT NULL,
    PRIMARY KEY (compartment_id, place)
);
CREATE INDEX IF NOT EXISTS idx_hidden_openings_place ON hidden_openings(place);
ALTER TABLE hidden_gone ADD COLUMN IF NOT EXISTS compartment_id VARCHAR(64);

-- Whoever writes an opening password, by hand too, makes a new place with it. Where the old one goes along, the writer
-- says so afterwards. Taking it away leaves the groups as they are, open to nobody by it.
CREATE OR REPLACE FUNCTION new_hidden_place() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.password_hash_root IS NULL THEN
        NEW.hidden_place := NULL;
        NEW.hidden_place_since := NULL;
    ELSIF TG_OP = 'INSERT' OR OLD.password_hash_root IS DISTINCT FROM NEW.password_hash_root THEN
        NEW.hidden_place := gen_random_uuid();
        NEW.hidden_place_since := NOW();
    END IF;
    RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS users_new_hidden_place ON users;
CREATE TRIGGER users_new_hidden_place BEFORE INSERT OR UPDATE OF password_hash_root ON users
    FOR EACH ROW EXECUTE FUNCTION new_hidden_place();

-- The groups of today go to who runs the organisation and has an opening password. Those that nobody gets are given
-- back on the server: scripts/hidden-groups.js.
UPDATE users SET hidden_place = gen_random_uuid(), hidden_place_since = NOW()
 WHERE password_hash_root IS NOT NULL AND hidden_place IS NULL;
INSERT INTO hidden_openings (compartment_id, place)
SELECT c.id, u.hidden_place
  FROM compartments c
  JOIN users u ON COALESCE(u.organization_id, 'org-default') = c.organization_id AND u.hidden_place IS NOT NULL
  LEFT JOIN memberships m ON m.user_id = u.id AND m.organization_id = c.organization_id
 WHERE c.is_hidden AND (m.role IN ('owner', 'admin') OR u.role = 'super-admin')
ON CONFLICT DO NOTHING;

-- As in 155, and with the group it was in.
CREATE OR REPLACE FUNCTION remember_hidden() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF TG_TABLE_NAME = 'nodes' THEN
        INSERT INTO hidden_gone (id, compartment_id)
        SELECT gone.id, h.id FROM compartments h,
               LATERAL (SELECT OLD.id UNION SELECT s.id FROM services s WHERE s.node_id = OLD.id) gone
         WHERE h.is_hidden AND h.id = COALESCE(OLD.compartment_id, 'cmp-' || COALESCE(OLD.organization_id, 'org-default'))
        ON CONFLICT DO NOTHING;
    ELSIF TG_TABLE_NAME = 'services' THEN
        INSERT INTO hidden_gone (id, compartment_id)
        SELECT OLD.id, h.id FROM nodes n
          JOIN compartments h ON h.id = COALESCE(n.compartment_id, 'cmp-' || COALESCE(n.organization_id, 'org-default'))
         WHERE n.id = OLD.node_id AND h.is_hidden
        ON CONFLICT DO NOTHING;
    ELSE
        INSERT INTO hidden_gone (id, compartment_id) SELECT OLD.id, OLD.id WHERE OLD.is_hidden ON CONFLICT DO NOTHING;
    END IF;
    RETURN OLD;
END $$;

-- A group that everybody sees is opened by no password; one made hidden again belongs to who hides it.
CREATE OR REPLACE FUNCTION close_shown_group() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM hidden_openings WHERE compartment_id = NEW.id;
    -- What was deleted from it before is not for whoever hides it next.
    UPDATE hidden_gone SET compartment_id = NULL WHERE compartment_id = NEW.id;
    RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS compartments_shown ON compartments;
CREATE TRIGGER compartments_shown AFTER UPDATE OF is_hidden ON compartments FOR EACH ROW
    WHEN (OLD.is_hidden AND NOT NEW.is_hidden) EXECUTE FUNCTION close_shown_group();
