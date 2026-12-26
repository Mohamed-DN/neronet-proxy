-- ADR 0079: somebody cannot open a service and had it looked at. What was found is theirs; an administrator sees it only when
-- they send it.
CREATE TABLE IF NOT EXISTS service_checks (
    id VARCHAR(64) PRIMARY KEY,
    service_id VARCHAR(64) NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    -- The device that looks whether the program answers, and on which port. The service may move meanwhile.
    node_id VARCHAR(64) NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    port INTEGER CHECK (port BETWEEN 1 AND 65535),
    -- Whether their device is connected, whether they may, whether the computer is on (services/ServiceCheck.js).
    found JSONB NOT NULL,
    program VARCHAR(8) NOT NULL CHECK (program IN ('asked', 'answers', 'silent', 'unknown')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    told_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_service_checks_asked ON service_checks (node_id) WHERE program = 'asked';
-- One word of a person about a service at a time.
CREATE UNIQUE INDEX IF NOT EXISTS idx_service_checks_told ON service_checks (service_id, user_id) WHERE told_at IS NOT NULL;
