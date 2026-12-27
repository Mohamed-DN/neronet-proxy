-- ADR 0086: alerts on Telegram, with a bot of one's own. Without a row in telegram_bot there is none, which is how it starts.

-- The bot of this server. Whoever has the token controls the bot, so it is sealed with the server's own key, as push_identity is.
CREATE TABLE IF NOT EXISTS telegram_bot (
    only_row BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (only_row),
    bot_id BIGINT NOT NULL,
    username VARCHAR(64) NOT NULL,
    token TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- Set while Telegram refuses the token: it was renewed or the bot was deleted.
    refused_at TIMESTAMPTZ,
    -- One server at a time reads what was written to the bot: Telegram gives each message once.
    reading_until TIMESTAMPTZ,
    next_update BIGINT NOT NULL DEFAULT 0
);

-- Somebody is linking their own chat: the hash of the code in their link, and who came with it, sealed, until they confirm.
CREATE TABLE IF NOT EXISTS telegram_links (
    user_id VARCHAR(64) PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    organization_id VARCHAR(64) NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    code_hash VARCHAR(64) NOT NULL UNIQUE,
    language VARCHAR(2) NOT NULL CHECK (language IN ('en', 'it')),
    time_zone VARCHAR(64) NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    came TEXT
);

-- A linked chat is one more place where somebody is told, under the same rules as a browser.
ALTER TABLE alert_browsers ADD COLUMN IF NOT EXISTS way VARCHAR(16) NOT NULL DEFAULT 'browser';
ALTER TABLE alert_browsers DROP CONSTRAINT IF EXISTS alert_browsers_way_check;
ALTER TABLE alert_browsers ADD CONSTRAINT alert_browsers_way_check CHECK (way IN ('browser', 'telegram'));
