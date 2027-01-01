/**
 * Where the judge writes to: the bot from outside and the chat of whoever switched survival mode on (ADR 0087, ADR 0097).
 * The one place that knows where these are kept.
 */
const { getPgPool } = require('../db/index');
const { CryptoShreddingService } = require('./CryptoShreddingService');
const TelegramBot = require('./TelegramBot');

/** { token, chat, person, language }, or null when that person has no chat with a bot that works. A private chat has the number of its person. */
async function telegramOf(userId) {
  const { rows } = await getPgPool().query(
    `SELECT t.token, c.chat, c.language, c.organization_id FROM watch_bot t JOIN watch_chats c ON c.bot_id = t.bot_id
       JOIN users u ON u.id = c.user_id
      WHERE c.user_id = $1 AND t.refused_at IS NULL AND u.role = 'super-admin' AND u.status = 'active'`,
    [userId]
  );
  if (!rows[0]) return null;
  const { token, chat, language, organization_id: organizationId } = rows[0];
  const number = Number(await CryptoShreddingService.openForOrg(organizationId, chat));
  return { token: await TelegramBot.openToken(token, TelegramBot.WATCH), chat: number, person: number, language };
}

module.exports = { telegramOf };
