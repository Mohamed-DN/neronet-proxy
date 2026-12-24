-- ADR 0066: since when the door has its device, so that one which never asks for a certificate is noticed. Null for a door
-- chosen before this migration.
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS door_since TIMESTAMPTZ;
-- When a move of the door last ended the rest after a certificate.
ALTER TABLE door_certificates ADD COLUMN IF NOT EXISTS rest_ended_at TIMESTAMPTZ;
