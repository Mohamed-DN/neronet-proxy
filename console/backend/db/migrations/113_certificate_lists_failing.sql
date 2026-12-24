-- ADR 0070: since when no look in the public lists went well. Silence would read as "nobody got a certificate".
ALTER TABLE door_certificates ADD COLUMN IF NOT EXISTS lists_failing_since TIMESTAMPTZ;
