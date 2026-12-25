-- ADR 0050: whether two devices of an organisation that run our own program may talk with a classical key exchange. TRUE leaves
-- out the pairs that cannot do the hybrid one. Store apps speak plain WireGuard and are not concerned.
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS require_hybrid BOOLEAN NOT NULL DEFAULT FALSE;
