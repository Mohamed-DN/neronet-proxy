-- An authenticator that somebody else took away from an account: until the person sets up a new one, the password alone
-- opens nothing, whatever SOVEREIGN_MFA_MANDATORY says. It stays afterwards, so that the person can read who did it.
ALTER TABLE users ADD COLUMN IF NOT EXISTS authenticator_reset_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS authenticator_reset_by VARCHAR(255);

-- The organisation whose owner or administrator blocked the account. NULL for a suspension by the platform, also one
-- from before this column: those only an administrator of the platform lifts.
ALTER TABLE users ADD COLUMN IF NOT EXISTS blocked_in_organization_id VARCHAR(64);
