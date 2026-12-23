-- More that starts the day over which an administrator has to wait to count as one of the two people of an erasure
-- (103_authority_since.sql): an account that is opened again, and a change in how an organisation's people sign in, also
-- when it is written into the table by hand.
-- Conditions without IN: PostgreSQL writes that differently after a restore, and the check of a restored backup compares
-- the text.
DROP TRIGGER IF EXISTS users_authority_since ON users;
CREATE TRIGGER users_authority_since BEFORE UPDATE OF role, status ON users FOR EACH ROW
  WHEN ((NEW.role = 'super-admin' AND OLD.role IS DISTINCT FROM NEW.role)
     OR (NEW.status = 'active' AND OLD.status IS DISTINCT FROM NEW.status))
  EXECUTE FUNCTION restart_authority();

CREATE OR REPLACE FUNCTION note_sign_in_change() RETURNS trigger AS $$
BEGIN
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Not for the secret alone: it is sealed anew when the key of the server is replaced, and opens no other way in.
DROP TRIGGER IF EXISTS oidc_configs_note_change ON organization_oidc_configs;
CREATE TRIGGER oidc_configs_note_change BEFORE UPDATE ON organization_oidc_configs FOR EACH ROW
  WHEN (OLD.id IS DISTINCT FROM NEW.id
     OR OLD.organization_id IS DISTINCT FROM NEW.organization_id
     OR OLD.issuer_url IS DISTINCT FROM NEW.issuer_url
     OR OLD.client_id IS DISTINCT FROM NEW.client_id
     OR OLD.group_mappings IS DISTINCT FROM NEW.group_mappings
     OR OLD.default_role IS DISTINCT FROM NEW.default_role
     OR OLD.enabled IS DISTINCT FROM NEW.enabled)
  EXECUTE FUNCTION note_sign_in_change();
