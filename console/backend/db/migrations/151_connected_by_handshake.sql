-- ADR 0094: whether a device with a store WireGuard app was connected at the minute of the sample, by its last handshake.
-- NULL: it was not measured, or the device has our program and is_live says it.
ALTER TABLE node_metric_samples ADD COLUMN IF NOT EXISTS handshake_live BOOLEAN;
