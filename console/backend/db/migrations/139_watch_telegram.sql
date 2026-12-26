-- ADR 0087: the watch of ADR 0085 can write to Telegram too, with a bot that is for it alone. In tables of their own, so that a
-- release before this one never takes it for the bot of the server or its chats for browsers.
CREATE TABLE IF NOT EXISTS watch_bot (LIKE telegram_bot INCLUDING ALL);
-- The choice of the watch that it was given for. Another device, or the same one chosen again, is not given the token.
ALTER TABLE watch_bot ADD COLUMN IF NOT EXISTS watch_chosen_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS watch_chats (
    user_id VARCHAR(64) PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    organization_id VARCHAR(64) NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    -- Another bot cannot write into the chats of the first.
    bot_id BIGINT NOT NULL,
    -- The number of the chat, sealed.
    chat TEXT NOT NULL,
    language VARCHAR(2) NOT NULL CHECK (language IN ('en', 'it')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT date_trunc('milliseconds', NOW())
);
CREATE INDEX IF NOT EXISTS watch_chats_organization ON watch_chats (organization_id);

-- Which of the two bots a person is linking their chat with. One at a time.
ALTER TABLE telegram_links ADD COLUMN IF NOT EXISTS for_watch BOOLEAN NOT NULL DEFAULT FALSE;
