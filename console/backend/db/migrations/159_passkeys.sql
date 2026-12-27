-- Sign in with a passkey (ADR 0099). Only the public half of a key is here.
CREATE TABLE IF NOT EXISTS passkeys (
    id UUID PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    credential_id TEXT NOT NULL UNIQUE,
    -- What the device knows the account by: random, so that it tells nothing.
    handle TEXT NOT NULL,
    public_key BYTEA NOT NULL,
    -- How often the key says it was used. Synced ones always say 0.
    uses BIGINT NOT NULL DEFAULT 0,
    transports TEXT[] NOT NULL DEFAULT '{}',
    -- The name of the console it was made at: it works at no other.
    host TEXT NOT NULL,
    name VARCHAR(60) NOT NULL,
    synced BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_used_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS passkeys_user_idx ON passkeys(user_id);

-- A question is answered once. The question itself is in a cookie of the browser that asked.
CREATE TABLE IF NOT EXISTS passkey_questions_used (
    id UUID PRIMARY KEY,
    expires_at TIMESTAMPTZ NOT NULL
);

-- With the key go the sessions it opened.
ALTER TABLE console_sessions ADD COLUMN IF NOT EXISTS passkey_id UUID REFERENCES passkeys(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS console_sessions_passkey_idx ON console_sessions(passkey_id) WHERE passkey_id IS NOT NULL;

-- Every change of the password takes the passkeys with it, whoever makes it and from wherever, unless the person's own
-- change says in its transaction that it is that. So does an account that is destroyed, and an authenticator taken away.
CREATE OR REPLACE FUNCTION passkeys_end_with_the_password() RETURNS TRIGGER AS $$
BEGIN
    IF NEW.status = 'revoked' AND OLD.status IS DISTINCT FROM NEW.status
       OR NEW.authenticator_reset_at IS DISTINCT FROM OLD.authenticator_reset_at AND NEW.authenticator_reset_at IS NOT NULL
       OR NEW.password_hash IS DISTINCT FROM OLD.password_hash
          AND current_setting('neronet.own_password_of', TRUE) IS DISTINCT FROM NEW.id THEN
        DELETE FROM passkeys WHERE user_id = NEW.id;
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS users_passkeys_end ON users;
CREATE TRIGGER users_passkeys_end AFTER UPDATE ON users
    FOR EACH ROW EXECUTE FUNCTION passkeys_end_with_the_password();
