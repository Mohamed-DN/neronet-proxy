-- ADR 0066: the certificate of a door, which this server orders and whose key it never has.
--
-- One row for an organisation that wants it. Without a row nothing outside is asked.
CREATE TABLE IF NOT EXISTS door_certificates (
    organization_id VARCHAR(64) PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
    -- The account at the authority. Its address is in the CAA record; its key is sealed with the organisation's data key.
    directory TEXT NOT NULL,
    account_url TEXT NOT NULL,
    account_key TEXT NOT NULL,
    authority VARCHAR(253) NOT NULL,
    -- Where the proof is written: a domain at deSEC, and a token that can write one text record of it (sealed too).
    proof_domain VARCHAR(253) NOT NULL,
    proof_token TEXT NOT NULL,
    -- What the door asked with last (DoorRequest), which device that was, and the certificate it uses.
    request_node VARCHAR(64),
    request_key TEXT,
    request_signature TEXT,
    in_use VARCHAR(64),
    -- The newest certificate: for which name, with which key, and its chain.
    name VARCHAR(255),
    chain TEXT,
    chain_key TEXT,
    fingerprint VARCHAR(64),
    not_before TIMESTAMPTZ,
    not_after TIMESTAMPTZ,
    -- CAA records beside ours, which let others order for the names too: those there are, and those an administrator
    -- accepted, because the provider adds them. Null while nobody accepted any.
    other_records TEXT[] NOT NULL DEFAULT '{}',
    accepted_records TEXT[],
    -- How the last try went.
    problem VARCHAR(32),
    detail TEXT,
    failing_since TIMESTAMPTZ,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_try_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
