-- Since when an account, and its role of owner or administrator in an organisation, has been what it is. Erasing for good
-- takes two people, and an account somebody made or promoted a moment ago is not a second person. Kept by triggers, as
-- roles are given in several places.
ALTER TABLE users ADD COLUMN IF NOT EXISTS authority_since TIMESTAMPTZ;
ALTER TABLE memberships ADD COLUMN IF NOT EXISTS authority_since TIMESTAMPTZ;

UPDATE users SET authority_since = COALESCE(created_at, NOW()) WHERE authority_since IS NULL;
UPDATE memberships SET authority_since = COALESCE(updated_at, created_at, NOW()) WHERE authority_since IS NULL;

ALTER TABLE users ALTER COLUMN authority_since SET DEFAULT NOW(), ALTER COLUMN authority_since SET NOT NULL;
ALTER TABLE memberships ALTER COLUMN authority_since SET DEFAULT NOW(), ALTER COLUMN authority_since SET NOT NULL;

CREATE OR REPLACE FUNCTION restart_authority() RETURNS trigger AS $$
BEGIN
  NEW.authority_since := NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS users_authority_since ON users;
CREATE TRIGGER users_authority_since BEFORE UPDATE OF role ON users FOR EACH ROW
  WHEN (NEW.role = 'super-admin' AND OLD.role IS DISTINCT FROM NEW.role)
  EXECUTE FUNCTION restart_authority();

-- Without IN: PostgreSQL writes that differently after a restore, and the check of a restored backup compares the text.
DROP TRIGGER IF EXISTS memberships_authority_since ON memberships;
CREATE TRIGGER memberships_authority_since BEFORE UPDATE OF role ON memberships FOR EACH ROW
  WHEN ((NEW.role = 'owner' OR NEW.role = 'admin') AND OLD.role <> 'owner' AND OLD.role <> 'admin')
  EXECUTE FUNCTION restart_authority();
