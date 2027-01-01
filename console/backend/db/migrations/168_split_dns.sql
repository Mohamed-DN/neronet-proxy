-- ADR 0105: the endings of names that a gateway asks of a resolver in its own home, and of nobody else. Off for every device
-- until an administrator says otherwise. Nothing that anybody asked for is ever written here.
CREATE TABLE IF NOT EXISTS split_dns (
    node_id VARCHAR(64) PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
    domains TEXT[] NOT NULL CHECK (cardinality(domains) BETWEEN 1 AND 16),
    -- An address of the home network and a port.
    resolver VARCHAR(21) NOT NULL,
    -- What the device last said of it.
    state VARCHAR(8) CHECK (state IN ('on', 'loading', 'silent', 'refused'))
);
