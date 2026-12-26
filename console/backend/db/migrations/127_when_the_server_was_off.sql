-- ADR 0056: when this server was last seen running, and when it was not.
CREATE TABLE IF NOT EXISTS server_alive (
    only_row BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (only_row),
    seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS server_stops (
    stopped_at TIMESTAMPTZ PRIMARY KEY,
    back_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
