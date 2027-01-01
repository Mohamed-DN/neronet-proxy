-- ADR 0102: bots with which other programs tell something on Telegram. In tables of their own: a release before this one never
-- takes such a bot, a chat of it or a link to it for one of the two that it knows.

CREATE TABLE IF NOT EXISTS bots (
    id VARCHAR(64) PRIMARY KEY,
    organization_id VARCHAR(64) NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    -- What a bot is for. A closed list, and it never changes: a bot that tells must not grow into one that acts.
    kind VARCHAR(16) NOT NULL CONSTRAINT bots_kind_check CHECK (kind IN ('programs')),
    -- From here to next_update as in telegram_bot. The number is the one at Telegram. All three are missing for programs that
    -- write through the bot of the server, under this name.
    bot_id BIGINT UNIQUE,
    username VARCHAR(64),
    token TEXT,
    name VARCHAR(64) NOT NULL,
    -- Whether addresses in what its programs say are passed on.
    links BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    refused_at TIMESTAMPTZ,
    reading_until TIMESTAMPTZ,
    next_update BIGINT NOT NULL DEFAULT 0,
    CONSTRAINT bots_whole_check CHECK (num_nulls(bot_id, username, token) IN (0, 3))
);
CREATE INDEX IF NOT EXISTS bots_organization ON bots (organization_id);

CREATE OR REPLACE FUNCTION keep_kind_of_bot() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'the kind of a bot never changes';
END $$;
DROP TRIGGER IF EXISTS bots_kind ON bots;
CREATE TRIGGER bots_kind BEFORE UPDATE ON bots
    FOR EACH ROW WHEN (OLD.kind IS DISTINCT FROM NEW.kind) EXECUTE FUNCTION keep_kind_of_bot();

-- The chats that hear a bot: one for each person who runs its organisation and linked their own. The number is sealed.
CREATE TABLE IF NOT EXISTS bot_chats (
    bot VARCHAR(64) NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    -- Missing for programs that write through the bot of the server: then it is the chat that the person linked with that one.
    chat TEXT,
    language VARCHAR(2) NOT NULL CHECK (language IN ('en', 'it')),
    -- There, the topic of these programs, and the row of alert_browsers whose chat has it.
    topic BIGINT,
    topic_in VARCHAR(64),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- Set while the last message did not get through.
    failed_at TIMESTAMPTZ,
    PRIMARY KEY (bot, user_id)
);
CREATE INDEX IF NOT EXISTS bot_chats_person ON bot_chats (user_id);

-- Somebody is linking their own chat, as in telegram_links: one bot at a time.
CREATE TABLE IF NOT EXISTS bot_links (
    user_id VARCHAR(64) PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    bot VARCHAR(64) NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    organization_id VARCHAR(64) NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    code_hash VARCHAR(64) NOT NULL UNIQUE,
    language VARCHAR(2) NOT NULL CHECK (language IN ('en', 'it')),
    time_zone VARCHAR(64) NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    came TEXT
);

-- Somebody is making one more bot in Telegram, from the bot of the server, as in telegram_making.
CREATE TABLE IF NOT EXISTS bot_making (
    user_id VARCHAR(64) PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    organization_id VARCHAR(64) NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name VARCHAR(64) NOT NULL,
    maker_id BIGINT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    bot_id BIGINT,
    username VARCHAR(64)
);

-- What programs said and Telegram has not taken yet: a row for each chat, sealed, deleted once it is sent or a day old.
CREATE TABLE IF NOT EXISTS bot_queue (
    -- The order in which a chat reads them.
    id BIGSERIAL PRIMARY KEY,
    -- The same for every chat of one message.
    message UUID NOT NULL,
    bot VARCHAR(64) NOT NULL,
    user_id VARCHAR(64) NOT NULL,
    body TEXT NOT NULL,
    taken_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    tries INTEGER NOT NULL DEFAULT 0,
    -- Not before. Whoever takes it to send it moves this on first, so that no other server does and a stop loses nothing.
    next_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    FOREIGN KEY (bot, user_id) REFERENCES bot_chats(bot, user_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS bot_queue_chat ON bot_queue (bot, user_id, id);

-- A key that tells does nothing else, and only through the one bot that it was made for.
ALTER TABLE connect_keys ADD COLUMN IF NOT EXISTS tell_bot_id VARCHAR(64) REFERENCES bots(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_connect_keys_bot ON connect_keys (tell_bot_id);
ALTER TABLE connect_keys DROP CONSTRAINT IF EXISTS connect_keys_can_check;
ALTER TABLE connect_keys ADD CONSTRAINT connect_keys_can_check
    CHECK (cardinality(can) > 0 AND can <@ ARRAY['devices', 'services', 'alerts', 'wake', 'tell']);
ALTER TABLE connect_keys DROP CONSTRAINT IF EXISTS connect_keys_tell_check;
ALTER TABLE connect_keys ADD CONSTRAINT connect_keys_tell_check
    CHECK (CASE WHEN 'tell' = ANY(can) THEN cardinality(can) = 1 AND (tell_bot_id IS NOT NULL OR ended_at IS NOT NULL)
                ELSE tell_bot_id IS NULL END);

-- The keys of a bot end with it, whoever deletes it.
CREATE OR REPLACE FUNCTION end_connect_keys_of_bot() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    UPDATE connect_keys SET ended_at = NOW(), ended_why = 'person' WHERE tell_bot_id = OLD.id AND ended_at IS NULL;
    RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS connect_keys_bot_gone ON bots;
CREATE TRIGGER connect_keys_bot_gone BEFORE DELETE ON bots FOR EACH ROW EXECUTE FUNCTION end_connect_keys_of_bot();

-- Whoever stops running an organisation loses the chat there, with what waits for it, in the same transaction. Asked as for the
-- keys (migrations 133 and 146). An account that is deleted takes its chats along.
CREATE OR REPLACE FUNCTION end_bot_chats_of_person() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
    person VARCHAR := CASE TG_TABLE_NAME WHEN 'users' THEN to_jsonb(OLD) ->> 'id' ELSE to_jsonb(OLD) ->> 'user_id' END;
BEGIN
    DELETE FROM bot_chats c USING bots b
     WHERE b.id = c.bot AND c.user_id = person AND NOT runs_organisation(person, b.organization_id);
    DELETE FROM bot_links l WHERE l.user_id = person AND NOT runs_organisation(person, l.organization_id);
    RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS bot_chats_member ON memberships;
CREATE TRIGGER bot_chats_member AFTER DELETE OR UPDATE OF role, user_id, organization_id ON memberships
    FOR EACH ROW EXECUTE FUNCTION end_bot_chats_of_person();
DROP TRIGGER IF EXISTS bot_chats_account ON users;
CREATE TRIGGER bot_chats_account AFTER UPDATE OF status, role, organization_id, provider_refused_at ON users
    FOR EACH ROW EXECUTE FUNCTION end_bot_chats_of_person();
