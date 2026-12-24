-- Sign-in through a provider, held by session instead of by person, and the shared sign-in of the Nero products
-- (ADR 0069). Off until an administrator of the platform sets it up.

-- strict: the provider is trusted by the keys stored here and by nothing it says later, a group is needed to come in,
-- and every renewal is checked again. The others keep the rules of an organisation's ordinary provider.
ALTER TABLE organization_oidc_configs
  ADD COLUMN IF NOT EXISTS strict BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS redirect_uri TEXT,
  ADD COLUMN IF NOT EXISTS signing_keys JSONB,
  -- Whether people who connected their account may still use the password they have here. Owners always may.
  ADD COLUMN IF NOT EXISTS linked_use_password BOOLEAN NOT NULL DEFAULT FALSE,
  -- What the administrator has to look at: a key that is not stored, or a client secret that is refused.
  ADD COLUMN IF NOT EXISTS trouble VARCHAR(32),
  ADD COLUMN IF NOT EXISTS trouble_since TIMESTAMPTZ;

ALTER TABLE organization_oidc_configs DROP CONSTRAINT IF EXISTS oidc_strict_is_complete;
ALTER TABLE organization_oidc_configs ADD CONSTRAINT oidc_strict_is_complete
  CHECK (NOT strict OR (signing_keys IS NOT NULL AND redirect_uri IS NOT NULL));
-- One for the whole server: its button is on the sign-in page.
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_shared_sign_in ON organization_oidc_configs (strict) WHERE strict;

-- Whoever chooses the keys can enter as anybody: that starts the day of waiting too (104_authority_restarts.sql).
DROP TRIGGER IF EXISTS oidc_configs_note_change ON organization_oidc_configs;
CREATE TRIGGER oidc_configs_note_change BEFORE UPDATE ON organization_oidc_configs FOR EACH ROW
  WHEN (OLD.id IS DISTINCT FROM NEW.id
     OR OLD.organization_id IS DISTINCT FROM NEW.organization_id
     OR OLD.issuer_url IS DISTINCT FROM NEW.issuer_url
     OR OLD.client_id IS DISTINCT FROM NEW.client_id
     OR OLD.group_mappings IS DISTINCT FROM NEW.group_mappings
     OR OLD.default_role IS DISTINCT FROM NEW.default_role
     OR OLD.enabled IS DISTINCT FROM NEW.enabled
     OR OLD.strict IS DISTINCT FROM NEW.strict
     OR OLD.signing_keys IS DISTINCT FROM NEW.signing_keys)
  EXECUTE FUNCTION note_sign_in_change();

-- One sign-in at a provider. It belongs to one session: a refresh token works once, and two devices are two sessions.
CREATE TABLE IF NOT EXISTS provider_sign_ins (
    id UUID PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    config_id VARCHAR(64) NOT NULL REFERENCES organization_oidc_configs(id) ON DELETE CASCADE,
    sub VARCHAR(255) NOT NULL,
    nonce VARCHAR(128) NOT NULL,
    refresh_token TEXT, -- sealed with the key of the organisation
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- When the person last proved there who they are, if the provider says so. It may have let them in without asking.
    authenticated_at TIMESTAMPTZ,
    -- When the provider was last asked and said yes.
    confirmed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    renewing_by UUID,
    renewing_until TIMESTAMPTZ,
    ended_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_provider_sign_ins_user ON provider_sign_ins(user_id);
CREATE INDEX IF NOT EXISTS idx_provider_sign_ins_config ON provider_sign_ins(config_id);

ALTER TABLE console_sessions
  ADD COLUMN IF NOT EXISTS provider_sign_in_id UUID REFERENCES provider_sign_ins(id) ON DELETE CASCADE;
ALTER TABLE console_mfa_challenges
  ADD COLUMN IF NOT EXISTS provider_sign_in_id UUID REFERENCES provider_sign_ins(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX IF NOT EXISTS idx_console_sessions_provider_sign_in
  ON console_sessions(provider_sign_in_id) WHERE provider_sign_in_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_mfa_challenges_provider_sign_in
  ON console_mfa_challenges(provider_sign_in_id) WHERE provider_sign_in_id IS NOT NULL;

-- However a session ends, the refresh token it had is not kept.
CREATE OR REPLACE FUNCTION forget_provider_sign_in() RETURNS trigger AS $$
BEGIN
  UPDATE provider_sign_ins SET ended_at = COALESCE(ended_at, NOW()), refresh_token = NULL
   WHERE id = NEW.provider_sign_in_id;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS console_sessions_forget_provider ON console_sessions;
CREATE TRIGGER console_sessions_forget_provider AFTER UPDATE OF revoked_at ON console_sessions FOR EACH ROW
  WHEN (NEW.revoked_at IS NOT NULL AND OLD.revoked_at IS NULL AND NEW.provider_sign_in_id IS NOT NULL)
  EXECUTE FUNCTION forget_provider_sign_in();

-- When somebody connected the account they already had, and the role it had then: disconnecting never leaves a higher one.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS oidc_linked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS oidc_role_before VARCHAR(32);

-- One token per person: no session uses it any more. People who signed in through a provider sign in once again.
UPDATE users SET oidc_refresh_token = NULL WHERE oidc_refresh_token IS NOT NULL;
