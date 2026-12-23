-- ADR 0052: how long the history is kept, and whether it holds network addresses. One row for the whole server,
-- because the history is one chain for all of it.
CREATE TABLE IF NOT EXISTS privacy_settings (
    only_row BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (only_row),
    -- NULL keeps it for good.
    history_days INTEGER CHECK (history_days IN (30, 90, 365)),
    record_addresses BOOLEAN NOT NULL DEFAULT TRUE,
    updated_by VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- A new server starts with an end. One that already has a history keeps it until its owner says otherwise: an
-- update must not delete anything.
INSERT INTO privacy_settings (history_days)
SELECT CASE WHEN EXISTS (SELECT 1 FROM audit_events) THEN NULL ELSE 90 END
ON CONFLICT DO NOTHING;

-- Where the chain starts once its oldest part is gone, signed like a checkpoint. Without it a missing beginning is
-- tampering.
CREATE TABLE IF NOT EXISTS audit_chain_starts (
    last_removed_sequence BIGINT PRIMARY KEY,
    last_removed_hash VARCHAR(64) NOT NULL,
    -- What the removed part had reached, so that the rest cannot go back to an older, weaker format or key.
    canonical_version SMALLINT NOT NULL,
    current_key BOOLEAN NOT NULL,
    signature TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
