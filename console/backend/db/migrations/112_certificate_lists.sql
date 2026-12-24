-- ADR 0070: a daily look in the public lists of certificates for one that this server did not order. Off until wanted.
ALTER TABLE door_certificates
    ADD COLUMN IF NOT EXISTS watch_lists BOOLEAN NOT NULL DEFAULT FALSE,
    -- SHA-256 of the public keys that certificates were ordered for, or that an administrator knows.
    ADD COLUMN IF NOT EXISTS known_keys TEXT[] NOT NULL DEFAULT '{}',
    -- Which ending was looked for, where the next look goes on, when it is due, and the last that went well.
    ADD COLUMN IF NOT EXISTS lists_ending VARCHAR(253),
    ADD COLUMN IF NOT EXISTS lists_after VARCHAR(100),
    ADD COLUMN IF NOT EXISTS lists_next_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS lists_seen_at TIMESTAMPTZ,
    -- What was found and nobody knows: key, names, issuer, from, until.
    ADD COLUMN IF NOT EXISTS strange_certificates JSONB NOT NULL DEFAULT '[]';
UPDATE door_certificates SET known_keys = ARRAY(
    SELECT DISTINCT encode(sha256(decode(k, 'base64')), 'hex') FROM unnest(ARRAY[chain_key, request_key]) k WHERE k IS NOT NULL
) WHERE known_keys = '{}';
