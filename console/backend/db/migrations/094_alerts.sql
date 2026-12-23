-- ADR 0056: alerts outside the console, sent to browsers with Web Push.

-- This server's name towards the push services of the browser makers. One for the whole server; the private half is
-- sealed with the server's own key, because it outlives every organisation.
CREATE TABLE IF NOT EXISTS push_identity (
    only_row BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (only_row),
    public_key TEXT NOT NULL,
    private_key TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- A browser that somebody asked to be told in. Whoever holds the address of a browser can make it ring, so it is
-- sealed, and found again by its hash.
CREATE TABLE IF NOT EXISTS alert_browsers (
    id VARCHAR(64) PRIMARY KEY,
    organization_id VARCHAR(64) NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    endpoint_hash VARCHAR(64) NOT NULL UNIQUE,
    subscription TEXT NOT NULL,
    label VARCHAR(64) NOT NULL,
    language VARCHAR(2) NOT NULL DEFAULT 'en' CHECK (language IN ('en', 'it')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- When the push service last took an alert for it, and when it last refused or could not be reached.
    sent_at TIMESTAMPTZ,
    failed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_alert_browsers_organization ON alert_browsers (organization_id);

-- Whoever leaves an organisation leaves its alerts, also if they come back.
CREATE OR REPLACE FUNCTION drop_alert_browsers_of_member() RETURNS trigger AS $$
BEGIN
    DELETE FROM alert_browsers WHERE organization_id = OLD.organization_id AND user_id = OLD.user_id;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_member_alert_browsers ON memberships;
CREATE TRIGGER trg_member_alert_browsers
    AFTER DELETE ON memberships
    FOR EACH ROW EXECUTE FUNCTION drop_alert_browsers_of_member();

-- What people were already told about. Writing the row is what gives one instance the right to tell them.
CREATE TABLE IF NOT EXISTS alerts_told (
    subject VARCHAR(160) PRIMARY KEY,
    organization_id VARCHAR(64) NOT NULL,
    told_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- When the reason was first seen gone. If it comes back, it is news once an hour has passed since told_at.
    ended_at TIMESTAMPTZ
);
