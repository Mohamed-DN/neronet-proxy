-- When the node of a credential last proved that it holds its key. A renewed credential keeps the moment of the one it
-- continues. The credentials that are there count from now, so nobody is asked at once.
ALTER TABLE node_credentials ADD COLUMN IF NOT EXISTS proved_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
