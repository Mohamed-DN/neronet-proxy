-- ADR 0100: the bots in one place, each with a name, and the second one made from the first.

-- What people call it in the console. Null shows where it belongs.
ALTER TABLE telegram_bot ADD COLUMN IF NOT EXISTS name VARCHAR(64);
ALTER TABLE watch_bot ADD COLUMN IF NOT EXISTS name VARCHAR(64);

-- Whether the bot of the watch says too that there is an alert, without what it is: the device outside could read that.
ALTER TABLE watch_chats ADD COLUMN IF NOT EXISTS doubled BOOLEAN NOT NULL DEFAULT FALSE;

-- Somebody is making the bot of the watch in Telegram, from the bot of the server. Password and code were checked when it began.
CREATE TABLE IF NOT EXISTS telegram_making (
    user_id VARCHAR(64) PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    name VARCHAR(64) NOT NULL,
    -- The bot that makes it, and the choice of the watch that it is for: with another one of either it is worth nothing.
    maker_id BIGINT NOT NULL,
    watch_chosen_at TIMESTAMPTZ NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    -- The new bot, once Telegram has told of it.
    bot_id BIGINT,
    username VARCHAR(64)
);

-- Whether a device that can watch the server reaches it without leaving the server's own network: it goes dark together with it.
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS beside_server BOOLEAN NOT NULL DEFAULT FALSE;
-- Somebody chose such a device all the same: they know better where it stands, and the page asks no more.
ALTER TABLE server_watch ADD COLUMN IF NOT EXISTS beside_accepted BOOLEAN NOT NULL DEFAULT FALSE;
