/**
 * This server's own bot on Telegram (ADR 0086): its sealed token, and how somebody links their own chat with it. It obeys nobody.
 * What is written to it is read only while a page of the console waits for the code of a link, and nothing but that code is
 * looked at.
 */
const crypto = require('crypto');
const { getPgPool, isPostgres } = require('../db/index');
const { CryptoShreddingService } = require('./CryptoShreddingService');
const EnrollmentService = require('./EnrollmentService');
const MfaSessionService = require('./MfaSessionService');
const Telegram = require('./Telegram');
const logger = require('../utils/logger');
const { logAuditEvent, recordAuditEvent } = require('../utils/audit');

/** What the token is sealed for. No organisation has this id. */
const SEALED_FOR = 'server:telegram';
const LINK_MINUTES = 10;
/** How many times in a row it reads on, when more was written than it takes at once. */
const MOST_READS = 3;
const START = /^\/start ([A-Za-z0-9_-]{22})$/;
const COME_BACK = {
  en: 'One more step: confirm in NeroNet that this is you.',
  it: 'Manca un passo: conferma in NeroNet che sei tu.'
};

let fetch;
const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });
const hashOf = (code) => crypto.createHash('sha256').update(code).digest('hex');

async function row() {
  if (!isPostgres()) return null;
  return (await getPgPool().query('SELECT * FROM telegram_bot')).rows[0] ?? null;
}

/** The token, open. Sealed with a retiring key of the server, it is sealed again with the new. */
async function openToken(sealed) {
  const { dek, current } = CryptoShreddingService.unwrapDEK(sealed, SEALED_FOR);
  if (!current) {
    await getPgPool().query('UPDATE telegram_bot SET token = $1 WHERE token = $2', [
      CryptoShreddingService.wrapDEK(dek, SEALED_FOR),
      sealed
    ]);
  }
  return dek.toString();
}

/** Remembers whether Telegram takes the token, for the settings. */
const takes = (bot, taken) =>
  Boolean(bot.refused_at) === taken &&
  getPgPool().query('UPDATE telegram_bot SET refused_at = $1 WHERE token = $2', [taken ? null : new Date(), bot.token]);

/** For the settings: which bot, and whether Telegram still takes its token. */
async function view() {
  const bot = await row();
  return bot && { username: bot.username, refused: Boolean(bot.refused_at) };
}

/** Gives the server its bot, or the same one its new token. The caller's own password was checked before. */
async function set(token, organizationId, actor, { proof, ipAddress }) {
  const me = await Telegram.call(token, 'getMe', {}, fetch);
  if (me.refused === 401) throw refuse(400, 'telegram_token_refused', 'Telegram does not know this token');
  if (!me.result) throw refuse(502, 'telegram_no_answer', 'Telegram does not answer this server');
  const { id, username } = me.result;
  if (String(id) !== token.split(':')[0] || !/^\w{5,64}$/.test(username)) {
    throw refuse(502, 'telegram_no_answer', 'Telegram gave an answer that is none');
  }
  // Another program gets what is written to this bot: a link would never arrive here.
  const hook = await Telegram.call(token, 'getWebhookInfo', {}, fetch);
  if (hook.result?.url) throw refuse(409, 'telegram_bot_in_use', 'another program reads this bot');

  const prepared = await MfaSessionService.prepareFreshProof(actor.id);
  await EnrollmentService.transaction(async (client) => {
    const { rows: people } = await client.query('SELECT role, status FROM users WHERE id = $1 FOR UPDATE', [actor.id]);
    if (people[0]?.role !== 'super-admin' || people[0].status !== 'active') {
      throw refuse(403, 'administrators_only', 'Only an administrator of the platform can do this');
    }
    const shown = await MfaSessionService.applyFreshProof(client, actor.id, prepared, proof);
    if (shown !== 'ok') throw refuse(400, `second_factor_${shown}`, 'A code of your own authenticator is needed');
    await client.query('LOCK TABLE telegram_bot IN SHARE ROW EXCLUSIVE MODE');
    const { rows: before } = await client.query('DELETE FROM telegram_bot RETURNING bot_id');
    await client.query('DELETE FROM telegram_links');
    // Another bot cannot write into the chats of the first.
    if (before[0] && before[0].bot_id !== String(id)) {
      await client.query("DELETE FROM alert_browsers WHERE way = 'telegram'");
    }
    await client.query('INSERT INTO telegram_bot (bot_id, username, token) VALUES ($1, $2, $3)', [
      id,
      username,
      CryptoShreddingService.wrapDEK(Buffer.from(token), SEALED_FOR)
    ]);
    await recordAuditEvent(client, {
      eventType: 'TELEGRAM_BOT_SET',
      organizationId,
      severity: 'warning',
      actorUserId: actor.id,
      actorUsername: actor.username,
      targetId: username,
      targetType: 'bot',
      message: `Alerts can go to Telegram with the bot @${username}`,
      ipAddress
    });
  });
}

/** Forgets the bot and every chat linked with it. */
async function remove(organizationId, actor, ipAddress) {
  const username = await EnrollmentService.transaction(async (client) => {
    const { rows } = await client.query('DELETE FROM telegram_bot RETURNING username');
    await client.query('DELETE FROM telegram_links');
    await client.query("DELETE FROM alert_browsers WHERE way = 'telegram'");
    return rows[0]?.username;
  });
  if (!username) throw refuse(404, 'no_telegram_bot', 'there is no bot');
  await logAuditEvent({
    eventType: 'TELEGRAM_BOT_REMOVED',
    organizationId,
    severity: 'warning',
    actorUserId: actor.id,
    actorUsername: actor.username,
    targetId: username,
    targetType: 'bot',
    message: `No alert goes to Telegram any more, @${username} was forgotten`,
    ipAddress
  });
}

/** Begins to link the caller's own chat: the address that opens the bot with a code, good once and for ten minutes. */
async function startLink(userId, organizationId, { language, timeZone }) {
  const bot = await row();
  if (!bot) throw refuse(404, 'no_telegram_bot', 'there is no bot');
  const code = crypto.randomBytes(16).toString('base64url');
  await getPgPool().query('DELETE FROM telegram_links WHERE expires_at < NOW()');
  await getPgPool().query(
    `INSERT INTO telegram_links (user_id, organization_id, code_hash, language, time_zone, expires_at)
     VALUES ($1, $2, $3, $4, $5, NOW() + INTERVAL '${LINK_MINUTES} minutes')
     ON CONFLICT (user_id) DO UPDATE SET organization_id = $2, code_hash = $3, language = $4, time_zone = $5, came = NULL,
       expires_at = EXCLUDED.expires_at`,
    [userId, organizationId, hashOf(code), language, timeZone]
  );
  return { url: `https://t.me/${bot.username}?start=${code}` };
}

/**
 * What a person is called there, for them to know it again. The name is chosen freely, so it holds nothing that could turn the
 * line around or look like a user name; only the user name belongs to one person.
 */
const nameOf = ({ first_name: first, last_name: last, username } = {}) => {
  const name = [first, last].filter((part) => typeof part === 'string').join(' ');
  const plain = name.replace(/[\p{C}\p{Zl}\p{Zp}@\uFE6B\uFF20]/gu, '').trim();
  return {
    name: [...plain].slice(0, 64).join('') || '?',
    username: typeof username === 'string' && /^\w{1,64}$/.test(username) ? username : null
  };
};

/** Somebody opened the bot with a code: the first one who comes with it. */
async function came(token, code, chat, from) {
  const pool = getPgPool();
  const { rows } = await pool.query(
    'SELECT organization_id, language FROM telegram_links WHERE code_hash = $1 AND came IS NULL AND expires_at > NOW()',
    [hashOf(code)]
  );
  if (!rows[0]) return;
  const who = JSON.stringify({ chat, ...nameOf(from) });
  const { rowCount } = await pool.query('UPDATE telegram_links SET came = $1 WHERE code_hash = $2 AND came IS NULL', [
    await CryptoShreddingService.sealForOrg(rows[0].organization_id, who),
    hashOf(code)
  ]);
  if (rowCount === 1) await Telegram.write(token, chat, COME_BACK[rows[0].language], rows[0].language, fetch);
}

/** Reads what was written to the bot. Answers with what stands in the way, if anything does. */
async function listen() {
  const pool = getPgPool();
  const { rows } = await pool.query(
    // After a quiet week Telegram goes on from any number, also a lower one, so where it was counts for a day only. Telegram
    // itself knows what was taken before, and keeps the rest no longer than that.
    `UPDATE telegram_bot SET reading_until = NOW() + INTERVAL '40 seconds',
            next_update = CASE WHEN reading_until > NOW() - INTERVAL '1 day' THEN next_update ELSE 0 END
      WHERE reading_until IS NULL OR reading_until < NOW() RETURNING *`
  );
  const bot = rows[0];
  // Another page is at it: this one finds in the table what that one hears.
  if (!bot) return null;
  let next = bot.next_update;
  try {
    const token = await openToken(bot.token);
    for (let i = 0; i < MOST_READS; i++) {
      const { result, refused } = await Telegram.call(
        token,
        'getUpdates',
        { offset: Number(next), limit: Telegram.AT_ONCE, timeout: 0, allowed_updates: ['message'] },
        fetch
      );
      if (!Array.isArray(result)) {
        if (refused === 401) await takes(bot, false);
        return { 401: 'telegram_token_refused', 409: 'telegram_bot_in_use' }[refused] ?? 'telegram_no_answer';
      }
      for (const { update_id: id, message } of result) {
        next = String(id + 1);
        const [, code] = START.exec(message?.text) ?? [];
        if (code && message.chat?.type === 'private') await came(token, code, message.chat.id, message.from);
      }
      if (result.length < Telegram.AT_ONCE) break;
    }
    await takes(bot, true);
    return null;
  } finally {
    await pool.query(
      `UPDATE telegram_bot SET reading_until = NOW() + INTERVAL '1 second', next_update = $1 WHERE token = $2`,
      [next, bot.token]
    );
  }
}

const openLink = async (userId) =>
  (await getPgPool().query('SELECT * FROM telegram_links WHERE user_id = $1 AND expires_at > NOW()', [userId])).rows[0];
const whoCame = async (link) => JSON.parse(await CryptoShreddingService.openForOrg(link.organization_id, link.came));

/** How far the caller's link is: { state: 'none' | 'waiting' | 'came', name, username, trouble }. Asking is what makes the bot listen. */
async function link(userId) {
  let mine = await openLink(userId);
  let trouble = null;
  if (mine && !mine.came) {
    try {
      trouble = await listen();
    } catch (err) {
      logger.warn(`[TELEGRAM] what was written to the bot cannot be read: ${err.message}`);
      trouble = 'telegram_no_answer';
    }
    mine = await openLink(userId);
  }
  if (!mine) return { state: 'none' };
  if (!mine.came) return { state: 'waiting', ...(trouble && { trouble }) };
  const { name, username } = await whoCame(mine);
  return { state: 'came', name, username };
}

/** The caller says that it is them: the chat, for AlertService to keep. */
async function takeLink(userId) {
  const { rows } = await getPgPool().query(
    `DELETE FROM telegram_links l USING telegram_bot t
      WHERE l.user_id = $1 AND l.expires_at > NOW() AND l.came IS NOT NULL RETURNING l.*, t.bot_id`,
    [userId]
  );
  if (!rows[0]) throw refuse(409, 'no_telegram_link', 'nobody came with the code, or it is too late');
  const { chat } = await whoCame(rows[0]);
  return {
    organizationId: rows[0].organization_id,
    language: rows[0].language,
    subscription: { endpoint: `telegram:${rows[0].bot_id}:${chat}`, chat, time_zone: rows[0].time_zone }
  };
}

const dropLink = (userId) => getPgPool().query('DELETE FROM telegram_links WHERE user_id = $1', [userId]);

/** One alert to one linked chat, and what became of it. */
async function tell(subscription, alert, language) {
  const bot = await row();
  if (!bot) return 'gone';
  const outcome = await Telegram.tell(await openToken(bot.token), subscription, alert, language, fetch);
  if (outcome === 'sent') await takes(bot, true);
  if (outcome === 'refused') await takes(bot, false);
  return outcome === 'refused' ? 'failed' : outcome;
}

module.exports = {
  view,
  set,
  remove,
  startLink,
  link,
  takeLink,
  dropLink,
  tell,
  /** For tests: what takes the place of Telegram. */
  setFetch: (instead) => {
    fetch = instead || undefined;
  }
};
