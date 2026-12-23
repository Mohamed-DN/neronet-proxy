-- The owner's signed list of an organisation's devices (ADR 0047), as uploaded. Nodes check the signature; for the
-- control plane it is only text. The newest is enough: every node keeps the last one it verified.
CREATE TABLE IF NOT EXISTS organization_device_lists (
    organization_id VARCHAR(64) PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
    serial BIGINT NOT NULL,
    bundle TEXT NOT NULL,
    uploaded_by VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
    uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
