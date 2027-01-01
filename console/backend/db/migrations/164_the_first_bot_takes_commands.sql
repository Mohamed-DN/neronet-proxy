-- ADR 0103: commands through the bot of the server, and bots that write to it. Only adds: an older release never reads the bot
-- by itself, and does not know these tables.

-- What one person may ask the bot for. It ends with the chat, whoever takes that away.
CREATE TABLE IF NOT EXISTS bot_commands (
    user_id VARCHAR(64) PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    organization_id VARCHAR(64) NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    chat VARCHAR(64) NOT NULL REFERENCES alert_browsers(id) ON DELETE CASCADE,
    -- What is only read. A closed list: whatever acts has a table of its own.
    may TEXT[] NOT NULL CHECK (may <@ ARRAY['status', 'devices', 'alerts']),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    -- A day and no time.
    last_used_on DATE,
    CHECK (expires_at <= created_at + INTERVAL '366 days')
);
CREATE INDEX IF NOT EXISTS bot_commands_chat ON bot_commands (chat);
CREATE INDEX IF NOT EXISTS bot_commands_organization ON bot_commands (organization_id);

-- The computers they may wake, each by a tick of its own.
CREATE TABLE IF NOT EXISTS bot_wakes (
    user_id VARCHAR(64) NOT NULL REFERENCES bot_commands(user_id) ON DELETE CASCADE,
    service_id VARCHAR(64) NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, service_id)
);
CREATE INDEX IF NOT EXISTS bot_wakes_service ON bot_wakes (service_id);

-- One question in a chat with its answer. Whoever loses the tick loses the question in the same transaction.
CREATE TABLE IF NOT EXISTS bot_orders (
    id UUID PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL,
    service_id VARCHAR(64) NOT NULL,
    -- Of the code in the button.
    code_hash CHAR(64) NOT NULL UNIQUE,
    -- The message the button is under. Until it is known the button does nothing.
    message BIGINT,
    asked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    confirmed_at TIMESTAMPTZ,
    -- When the device beside the computer heard of it. Once.
    told_at TIMESTAMPTZ,
    FOREIGN KEY (user_id, service_id) REFERENCES bot_wakes(user_id, service_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS bot_orders_person ON bot_orders (user_id, asked_at);
CREATE INDEX IF NOT EXISTS bot_orders_service ON bot_orders (service_id) WHERE confirmed_at IS NOT NULL AND told_at IS NULL;

-- Whoever stops running the organisation, as for the chats of bots (migration 162).
CREATE OR REPLACE FUNCTION end_bot_commands_of_person() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
    person VARCHAR := CASE TG_TABLE_NAME WHEN 'users' THEN to_jsonb(OLD) ->> 'id' ELSE to_jsonb(OLD) ->> 'user_id' END;
BEGIN
    DELETE FROM bot_commands c WHERE c.user_id = person AND NOT runs_organisation(person, c.organization_id);
    RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS bot_commands_member ON memberships;
CREATE TRIGGER bot_commands_member AFTER DELETE OR UPDATE OF role, user_id, organization_id ON memberships
    FOR EACH ROW EXECUTE FUNCTION end_bot_commands_of_person();
DROP TRIGGER IF EXISTS bot_commands_account ON users;
CREATE TRIGGER bot_commands_account AFTER UPDATE OF status, role, organization_id, provider_refused_at ON users
    FOR EACH ROW EXECUTE FUNCTION end_bot_commands_of_person();

-- The same chat linked by another account, or for another organisation: what the first allowed is over.
CREATE OR REPLACE FUNCTION end_bot_commands_of_chat() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM bot_commands WHERE chat = OLD.id;
    RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS bot_commands_chat_moved ON alert_browsers;
CREATE TRIGGER bot_commands_chat_moved AFTER UPDATE OF user_id, organization_id ON alert_browsers
    FOR EACH ROW WHEN (OLD.user_id IS DISTINCT FROM NEW.user_id OR OLD.organization_id IS DISTINCT FROM NEW.organization_id)
    EXECUTE FUNCTION end_bot_commands_of_chat();

-- A bot of somebody's own that writes to the bot of the server. Its number counts, never its name.
ALTER TABLE bots ADD COLUMN IF NOT EXISTS sender_id BIGINT;
ALTER TABLE bots ADD COLUMN IF NOT EXISTS sender_name VARCHAR(64);
CREATE UNIQUE INDEX IF NOT EXISTS bots_sender ON bots (sender_id);
ALTER TABLE bots DROP CONSTRAINT IF EXISTS bots_sender_check;
ALTER TABLE bots ADD CONSTRAINT bots_sender_check
    CHECK (num_nulls(sender_id, sender_name) IN (0, 2) AND (sender_id IS NULL OR token IS NULL));

-- Somebody is connecting such a bot: the hash of the code it has to send, and the number of the one that sent it.
CREATE TABLE IF NOT EXISTS bot_senders_waiting (
    bot VARCHAR(64) PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
    user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    username VARCHAR(64) NOT NULL,
    code_hash CHAR(64) NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    came BIGINT
);
CREATE INDEX IF NOT EXISTS bot_senders_waiting_person ON bot_senders_waiting (user_id);

-- A message counts once, also when Telegram gives it again after a stop. Kept for two days: Telegram keeps them for one.
CREATE TABLE IF NOT EXISTS bot_heard (
    sender_id BIGINT NOT NULL,
    message BIGINT NOT NULL,
    at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (sender_id, message)
);
CREATE INDEX IF NOT EXISTS bot_heard_at ON bot_heard (at);
