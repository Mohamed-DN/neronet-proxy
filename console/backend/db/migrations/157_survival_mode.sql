-- ADR 0097: a server elsewhere keeps the network going while this one is dark, and a judge says whose turn it is. Off without a row.
CREATE TABLE IF NOT EXISTS stand_in (
    only_row BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (only_row),
    -- Null while it is off. The keys stay, so that the other two need not be told new ones.
    on_since TIMESTAMPTZ,
    chosen_by VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
    home_key CHAR(64) NOT NULL,
    -- { key, credentials, shares }, sealed: the private key of this server, what the credentials of the devices are made from,
    -- and the halves of the keys of the box that the judge has confirmed.
    secrets TEXT NOT NULL,
    url TEXT,
    server_key CHAR(64),
    judge_url TEXT,
    judge_key CHAR(64),
    backup_days SMALLINT NOT NULL DEFAULT 30 CHECK (backup_days BETWEEN 1 AND 90),
    -- Rises with every signed request, one for the judge and one for the stand-in.
    counter BIGINT NOT NULL DEFAULT 0,
    stand_in_counter BIGINT NOT NULL DEFAULT 0,
    -- The highest number of a change of command that was ever heard of. Never lowered.
    number BIGINT NOT NULL DEFAULT 0,
    -- The settings that the judge has confirmed, as a hash. Null: it has to be given them.
    settings_hash CHAR(64),
    -- The judge has to be told that it is off.
    ending BOOLEAN NOT NULL DEFAULT FALSE,
    phase VARCHAR(16),
    judge_heard_at TIMESTAMPTZ,
    stand_in_heard_at TIMESTAMPTZ,
    back_at TIMESTAMPTZ,
    -- The newest grant that gave command to this server, as it came.
    home_grant TEXT,
    home_grant_number BIGINT NOT NULL DEFAULT 0,
    -- The newest grant of the stand-in, and the newest number for which the judge let it take away.
    running_number BIGINT,
    running_until TIMESTAMPTZ,
    people_number BIGINT,
    -- The codes that were made before the end of that one are gone.
    codes_number BIGINT NOT NULL DEFAULT 0,
    -- When the judge last said that this server commands, and what that was when `away_number` began.
    commanded_at TIMESTAMPTZ,
    away_number BIGINT,
    away_since TIMESTAMPTZ,
    -- How far the list of the stand-in was read and applied, and whether that was all of it.
    read_number BIGINT,
    read_up_to BIGINT NOT NULL DEFAULT 0,
    read_whole BOOLEAN NOT NULL DEFAULT FALSE,
    box_number BIGINT NOT NULL DEFAULT 0,
    box_at TIMESTAMPTZ,
    judge_trouble VARCHAR(32),
    stand_in_trouble VARCHAR(32),
    list_trouble VARCHAR(32),
    drill_until TIMESTAMPTZ
);

-- What the stand-in closed, and what was done about it here.
CREATE TABLE IF NOT EXISTS stand_in_entries (
    -- For the page, where `n` would show that something was left out.
    id UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    number BIGINT NOT NULL,
    n BIGINT NOT NULL,
    kind VARCHAR(16) NOT NULL CHECK (kind IN ('device', 'person')),
    subject VARCHAR(64) NOT NULL,
    keys TEXT[] NOT NULL DEFAULT '{}',
    closed_at TIMESTAMPTZ NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- The devices of its keys, the keys that no device has here, and whether an account was blocked.
    node_ids TEXT[] NOT NULL DEFAULT '{}',
    unknown_keys TEXT[] NOT NULL DEFAULT '{}',
    blocked_account BOOLEAN NOT NULL DEFAULT FALSE,
    lifted_at TIMESTAMPTZ,
    lifted_by VARCHAR(64),
    PRIMARY KEY (number, n)
);

-- What somebody who was blocked there made or received here meanwhile. It waits for an administrator of the platform.
CREATE TABLE IF NOT EXISTS stand_in_held (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    number BIGINT NOT NULL,
    n BIGINT NOT NULL,
    kind VARCHAR(16) NOT NULL CHECK (kind IN ('device', 'person', 'role', 'access', 'member', 'rule', 'relay', 'change')),
    target_id TEXT NOT NULL,
    organization_id VARCHAR(64),
    name TEXT,
    -- What it takes to give it back.
    before JSONB,
    -- False: this server could not stop it, somebody has to look at it.
    stopped BOOLEAN NOT NULL,
    made_at TIMESTAMPTZ,
    held_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    decision VARCHAR(8) CHECK (decision IN ('yes', 'leave')),
    decided_at TIMESTAMPTZ,
    decided_by VARCHAR(64),
    UNIQUE (number, kind, target_id)
);

-- The codes with which an administrator signs in at the stand-in, once each.
CREATE TABLE IF NOT EXISTS stand_in_codes (
    sha256 CHAR(64) PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS stand_in_codes_user ON stand_in_codes (user_id);

-- After a person or a group was erased for good: the stand-in keeps no older box, and the halves of the keys are made anew. A
-- table of its own, so that no erasure waits for the row above.
CREATE TABLE IF NOT EXISTS stand_in_erasures (
    id BIGINT PRIMARY KEY GENERATED ALWAYS AS IDENTITY
);
CREATE OR REPLACE FUNCTION tell_stand_in_of_erasure() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO stand_in_erasures SELECT FROM stand_in WHERE on_since IS NOT NULL AND EXISTS (SELECT 1 FROM gone);
    RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS stand_in_user_erased ON users;
CREATE TRIGGER stand_in_user_erased AFTER DELETE ON users REFERENCING OLD TABLE AS gone
    FOR EACH STATEMENT EXECUTE FUNCTION tell_stand_in_of_erasure();
DROP TRIGGER IF EXISTS stand_in_compartment_erased ON compartments;
CREATE TRIGGER stand_in_compartment_erased AFTER DELETE ON compartments REFERENCING OLD TABLE AS gone
    FOR EACH STATEMENT EXECUTE FUNCTION tell_stand_in_of_erasure();
