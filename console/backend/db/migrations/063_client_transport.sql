-- What an app device says about its own connection (ADR 0040 addendum, part C; ADR 0032 addendum).
--
-- The node's heartbeat carries `client_transport`: the method the app uses now (direct UDP or the relay),
-- since when, why it left UDP, and whether the exit it chose answers (it has completed a WireGuard handshake
-- recently). The console shows it to the device's owner and to administrators. It is the device's own word,
-- stored as received after validation, shown as such with the time it was reported, and never used to decide
-- what a device may do.
--
-- Reversible: the columns are only ever read for display. To go back, DROP COLUMN each of them.
-- Idempotent: ADD COLUMN IF NOT EXISTS.
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS client_transport_method VARCHAR(8)
    CHECK (client_transport_method IS NULL OR client_transport_method IN ('udp', 'relay'));
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS client_transport_since TIMESTAMPTZ;
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS client_udp_failed_reason VARCHAR(16)
    CHECK (client_udp_failed_reason IS NULL
           OR client_udp_failed_reason IN ('no_handshake', 'went_quiet', 'not_allowed', 'error'));
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS client_exit_state VARCHAR(16)
    CHECK (client_exit_state IS NULL
           OR client_exit_state IN ('waiting', 'active', 'answering', 'not_answering'));
-- When the device last said it. A report older than the freshness window is not shown: an app that went
-- away stops reporting, and its last words are not its state.
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS client_transport_reported_at TIMESTAMPTZ;
