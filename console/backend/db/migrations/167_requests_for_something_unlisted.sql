-- A member asks for something that no page of theirs lists, in their own words (ADR 0053). It names no service, because
-- telling them whether there is one would say what the network holds.
CREATE TABLE IF NOT EXISTS open_requests (
    id VARCHAR(64) PRIMARY KEY,
    organization_id VARCHAR(64) NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    wanted VARCHAR(100) NOT NULL,
    reason VARCHAR(300) NOT NULL DEFAULT '',
    status VARCHAR(9) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'withdrawn')),
    decided_by VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
    decided_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- One waits at a time: the answer to it is a conversation, not a list.
CREATE UNIQUE INDEX IF NOT EXISTS idx_open_requests_one_pending
    ON open_requests (organization_id, user_id) WHERE status = 'pending';

CREATE OR REPLACE FUNCTION drop_open_requests_of_member() RETURNS trigger AS $$
BEGIN
    DELETE FROM open_requests WHERE organization_id = OLD.organization_id AND user_id = OLD.user_id;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_member_open_requests ON memberships;
CREATE TRIGGER trg_member_open_requests
    AFTER DELETE ON memberships
    FOR EACH ROW EXECUTE FUNCTION drop_open_requests_of_member();
