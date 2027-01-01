-- ADR 0095: what an administrator was told of in the last days, and when it was over. No names: those are looked up when somebody
-- reads it, so what was deleted, or hidden since, has none here either.
CREATE TABLE IF NOT EXISTS alert_log (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    subject VARCHAR(255) NOT NULL,
    kind VARCHAR(32) NOT NULL,
    organization_id VARCHAR(64) NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    -- Whom it is about: who that is does not hear of it, or alone does.
    about VARCHAR(64) REFERENCES users(id) ON DELETE CASCADE,
    platform BOOLEAN NOT NULL,
    -- 'device:', 'service:' or 'person:' and an id.
    target VARCHAR(80),
    node_id VARCHAR(64),
    began_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ended_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_alert_log_open ON alert_log (subject) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_alert_log_past ON alert_log (organization_id, ended_at DESC);
CREATE INDEX IF NOT EXISTS idx_alert_log_node ON alert_log (node_id);
