-- ADR 0094: whether a device with a store WireGuard app was connected at the minute of the sample, by its last handshake.
-- NULL: it was not measured, or the device has our program and is_live says it.
ALTER TABLE node_metric_samples ADD COLUMN IF NOT EXISTS handshake_live BOOLEAN;

-- Whether the map shows it. Turned on again it begins at past_since: what was hidden stays hidden.
ALTER TABLE privacy_settings ADD COLUMN IF NOT EXISTS show_past BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE privacy_settings ADD COLUMN IF NOT EXISTS past_since TIMESTAMPTZ;
