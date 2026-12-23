-- What must outlive an account. A trigger, so that it holds for every way an account is deleted.

-- People who signed in through a provider and whose account was deleted: the provider still knows them, and would give
-- them a new account at their next sign-in. Only a hash is kept. An administrator of the organisation can forget them.
CREATE TABLE IF NOT EXISTS removed_sign_ins (
    oidc_idp_id VARCHAR(64) NOT NULL REFERENCES organization_oidc_configs(id) ON DELETE CASCADE,
    sub_hash CHAR(64) NOT NULL,
    removed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (oidc_idp_id, sub_hash)
);

CREATE OR REPLACE FUNCTION before_account_deleted() RETURNS TRIGGER AS $$
BEGIN
  IF OLD.oidc_sub IS NOT NULL THEN
    INSERT INTO removed_sign_ins (oidc_idp_id, sub_hash)
      SELECT c.id, encode(sha256(convert_to(OLD.oidc_sub, 'UTF8')), 'hex')
        FROM organization_oidc_configs c WHERE c.id = OLD.oidc_idp_id
      ON CONFLICT DO NOTHING;
  END IF;
  -- The key of the server's configuration belongs to the installation. Deleted with the account it was filed under,
  -- it would lose the mark that an administrator had revoked it, and work again after a restart.
  UPDATE preauth_keys SET owner_id = heir.id
    FROM (SELECT id FROM users WHERE role = 'super-admin' AND status = 'active' AND id <> OLD.id
           ORDER BY created_at, id LIMIT 1) heir
   WHERE preauth_keys.id = 'pak_bootstrap_admin' AND owner_id = OLD.id;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_users_before_delete ON users;
CREATE TRIGGER trg_users_before_delete BEFORE DELETE ON users
  FOR EACH ROW EXECUTE FUNCTION before_account_deleted();

-- Somebody an administrator had suspended before their organisation was deleted stays so when another one adds them.
ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_before_removal BOOLEAN NOT NULL DEFAULT FALSE;
