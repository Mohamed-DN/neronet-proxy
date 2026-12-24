-- ADR 0067: a thing of the home network may answer phones at the address it has there, also from outside.
ALTER TABLE services ADD COLUMN IF NOT EXISTS home_address BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE services DROP CONSTRAINT IF EXISTS services_home_address_check;
ALTER TABLE services ADD CONSTRAINT services_home_address_check CHECK (NOT home_address OR lan_host IS NOT NULL);
-- Two homes can have the same addresses. A phone sends to one of them, so one thing has it.
CREATE UNIQUE INDEX IF NOT EXISTS idx_services_home_address ON services (organization_id, lan_host, lan_port) WHERE home_address;
