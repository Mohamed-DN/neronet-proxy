-- ADR 0072: names of trackers and dangerous sites that a gateway does not answer, or the filter a home has already. Off for
-- every device until an administrator says otherwise. Nothing that anybody asked for is ever written here.
CREATE TABLE IF NOT EXISTS name_filters (
    node_id VARCHAR(64) PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
    mode VARCHAR(8) NOT NULL CHECK (mode IN ('lists', 'own')),
    -- The resolver of the home's own filter: an address of the home network and a port.
    resolver VARCHAR(21) CHECK ((mode = 'own') = (resolver IS NOT NULL)),
    -- What the device last said of it.
    state VARCHAR(8) CHECK (state IN ('on', 'loading', 'old', 'failed', 'silent', 'refused')),
    entries INTEGER NOT NULL DEFAULT 0
);

-- Which lists an organisation uses, and the names it lets through whatever they say.
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS name_lists TEXT[] NOT NULL DEFAULT '{ads,danger}';
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS name_exceptions TEXT[] NOT NULL DEFAULT '{}';

-- The lists as this server fetched them, one name on each line, compressed. Only those that somebody uses are here.
CREATE TABLE IF NOT EXISTS name_lists (
    id VARCHAR(32) PRIMARY KEY,
    sha256 CHAR(64),
    packed BYTEA,
    entries INTEGER NOT NULL DEFAULT 0,
    etag VARCHAR(200),
    fetched_at TIMESTAMPTZ,
    next_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    failing_since TIMESTAMPTZ
);
