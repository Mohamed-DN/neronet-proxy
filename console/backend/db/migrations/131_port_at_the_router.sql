-- ADR 0083: whether an administrator wants the device to ask its home router to let packets for its WireGuard port in, and
-- what the router answered last: {state, port, with, code}. Off for every device until somebody switches it on.
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS router_port BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS router_port_state JSONB;
