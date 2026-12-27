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
const { shown } = require('../utils/products');

/**
 * The two bots: of the server, and the one that is for the watch alone (ADR 0087). Two, because the watch has to hold the token of
 * its own. The tokens are sealed for ids that no organisation has.
 */
const SERVER = { table: 'telegram_bot', sealedFor: 'server:telegram', forWatch: false };
const WATCH = { table: 'watch_bot', sealedFor: 'server:telegram-watch', forWatch: true };
const LINK_MINUTES = 10;
/** How many times in a row it reads on, when more was written than it takes at once. */
const MOST_READS = 3;
const START = /^\/start ([A-Za-z0-9_-]{22})$/;
const COME_BACK = {
  en: shown('One more step: confirm in NeroNet that this is you.'),
  it: shown('Manca un passo: conferma in NeroNet che sei tu.')
};

/** What a node announces that can write to Telegram as the watch. */
const WATCH_CAPABILITY = 'server-watch-telegram-v1';

let fetch;
const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });
const hashOf = (code) => crypto.createHash('sha256').update(code).digest('hex');

async function row(of = SERVER) {
  if (!isPostgres()) return null;
  return (await getPgPool().query(`SELECT * FROM ${of.table}`)).rows[0] ?? null;
}

/** The token, open. Sealed with a retiring key of the server, it is sealed again with the new. */
async function openToken(sealed, of = SERVER) {
  const { dek, current } = CryptoShreddingService.unwrapDEK(sealed, of.sealedFor);
  if (!current) {
    await getPgPool().query(`UPDATE ${of.table} SET token = $1 WHERE token = $2`, [
      CryptoShreddingService.wrapDEK(dek, of.sealedFor),
      sealed
    ]);
  }
  return dek.toString();
}

/** Remembers whether Telegram takes the token, for the settings. */
const takes = (bot, taken, of = SERVER) =>
  Boolean(bot.refused_at) === taken &&
  getPgPool().query(`UPDATE ${of.table} SET refused_at = $1 WHERE token = $2`, [taken ? null : new Date(), bot.token]);

/** For the settings: which bot, and whether Telegram still takes its token. */
async function view() {
  const bot = await row();
  return bot && { username: bot.username, refused: Boolean(bot.refused_at) };
}

/** Gives a bot to the server or the watch, or the same one its new token. The caller's own password was checked before. */
async function set(token, organizationId, actor, { proof, ipAddress }, of = SERVER) {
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
    // In the order in which choosing a watch takes them.
    await client.query('LOCK TABLE server_watch, telegram_bot, watch_bot IN SHARE ROW EXCLUSIVE MODE');
    // Whoever steals the watch would have the bot that everything is told with.
    const { rowCount: same } = await client.query(
      `SELECT 1 FROM ${(of.forWatch ? SERVER : WATCH).table} WHERE bot_id = $1`,
      [id]
    );
    if (same > 0) throw refuse(409, 'telegram_same_bot', 'the server and the watch need a bot each');
    let chosen = null;
    if (of.forWatch) {
      const { rows: watch } = await client.query(
        `SELECT w.chosen_at FROM server_watch w JOIN nodes n ON n.id = w.node_id
          WHERE w.ended_at IS NULL AND $1 = ANY(n.node_capabilities)`,
        [WATCH_CAPABILITY]
      );
      if (!watch[0]) throw refuse(409, 'watch_cannot_write', 'no device watches that can write to Telegram');
      chosen = watch[0].chosen_at;
    }
    const { rows: before } = await client.query(`DELETE FROM ${of.table} RETURNING bot_id`);
    await client.query('DELETE FROM telegram_links WHERE for_watch = $1', [of.forWatch]);
    // Another bot cannot write into the chats of the first.
    if (of.forWatch) {
      await client.query('DELETE FROM watch_chats WHERE bot_id <> $1', [id]);
    } else if (before[0] && before[0].bot_id !== String(id)) {
      await client.query("DELETE FROM alert_browsers WHERE way = 'telegram'");
    }
    const sealed = CryptoShreddingService.wrapDEK(Buffer.from(token), of.sealedFor);
    await client.query(`INSERT INTO ${of.table} (bot_id, username, token) VALUES ($1, $2, $3)`, [id, username, sealed]);
    if (of.forWatch) await client.query('UPDATE watch_bot SET watch_chosen_at = $1', [chosen]);
    await recordAuditEvent(client, {
      eventType: 'TELEGRAM_BOT_SET',
      organizationId,
      severity: 'warning',
      actorUserId: actor.id,
      actorUsername: actor.username,
      targetId: username,
      targetType: 'bot',
      message: of.forWatch
        ? `The device that watches the server can write to Telegram with the bot @${username}`
        : `Alerts can go to Telegram with the bot @${username}`,
      ipAddress
    });
  });
}

/** Forgets the bot and every chat linked with it. */
async function remove(organizationId, actor, ipAddress, of = SERVER) {
  const username = await EnrollmentService.transaction(async (client) => {
    const { rows } = await client.query(`DELETE FROM ${of.table} RETURNING username`);
    await client.query('DELETE FROM telegram_links WHERE for_watch = $1', [of.forWatch]);
    await client.query(of.forWatch ? 'DELETE FROM watch_chats' : "DELETE FROM alert_browsers WHERE way = 'telegram'");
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
    message: of.forWatch
      ? `The device that watches the server no longer writes to Telegram, @${username} was forgotten`
      : `No alert goes to Telegram any more, @${username} was forgotten`,
    ipAddress
  });
}

/** Begins to link the caller's own chat: the address that opens the bot with a code, good once and for ten minutes. */
async function startLink(userId, organizationId, { language, timeZone }, of = SERVER) {
  const bot = await row(of);
  if (!bot) throw refuse(404, 'no_telegram_bot', 'there is no bot');
  const code = crypto.randomBytes(16).toString('base64url');
  await getPgPool().query('DELETE FROM telegram_links WHERE expires_at < NOW()');
  await getPgPool().query(
    `INSERT INTO telegram_links (user_id, organization_id, code_hash, language, time_zone, for_watch, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW() + INTERVAL '${LINK_MINUTES} minutes')
     ON CONFLICT (user_id) DO UPDATE SET organization_id = $2, code_hash = $3, language = $4, time_zone = $5, for_watch = $6,
       came = NULL, expires_at = EXCLUDED.expires_at`,
    [userId, organizationId, hashOf(code), language, timeZone, of.forWatch]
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
async function came(token, code, chat, from, of) {
  const pool = getPgPool();
  const { rows } = await pool.query(
    `SELECT organization_id, language FROM telegram_links
      WHERE code_hash = $1 AND for_watch = $2 AND came IS NULL AND expires_at > NOW()`,
    [hashOf(code), of.forWatch]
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
async function listen(of) {
  const pool = getPgPool();
  const { rows } = await pool.query(
    // After a quiet week Telegram goes on from any number, also a lower one, so where it was counts for a day only. Telegram
    // itself knows what was taken before, and keeps the rest no longer than that.
    `UPDATE ${of.table} SET reading_until = NOW() + INTERVAL '40 seconds',
            next_update = CASE WHEN reading_until > NOW() - INTERVAL '1 day' THEN next_update ELSE 0 END
      WHERE reading_until IS NULL OR reading_until < NOW() RETURNING *`
  );
  const bot = rows[0];
  // Another page is at it: this one finds in the table what that one hears.
  if (!bot) return null;
  let next = bot.next_update;
  try {
    const token = await openToken(bot.token, of);
    for (let i = 0; i < MOST_READS; i++) {
      const { result, refused } = await Telegram.call(
        token,
        'getUpdates',
        { offset: Number(next), limit: Telegram.AT_ONCE, timeout: 0, allowed_updates: ['message'] },
        fetch
      );
      if (!Array.isArray(result)) {
        if (refused === 401) await takes(bot, false, of);
        return { 401: 'telegram_token_refused', 409: 'telegram_bot_in_use' }[refused] ?? 'telegram_no_answer';
      }
      for (const { update_id: id, message } of result) {
        next = String(id + 1);
        const [, code] = START.exec(message?.text) ?? [];
        if (code && message.chat?.type === 'private') await came(token, code, message.chat.id, message.from, of);
      }
      if (result.length < Telegram.AT_ONCE) break;
    }
    await takes(bot, true, of);
    return null;
  } finally {
    await pool.query(
      `UPDATE ${of.table} SET reading_until = NOW() + INTERVAL '1 second', next_update = $1 WHERE token = $2`,
      [next, bot.token]
    );
  }
}

async function openLink(userId, of) {
  const { rows } = await getPgPool().query(
    'SELECT * FROM telegram_links WHERE user_id = $1 AND for_watch = $2 AND expires_at > NOW()',
    [userId, of.forWatch]
  );
  return rows[0];
}
const whoCame = async (link) => JSON.parse(await CryptoShreddingService.openForOrg(link.organization_id, link.came));

/** How far the caller's link is: { state: 'none' | 'waiting' | 'came', name, username, trouble }. Asking is what makes the bot listen. */
async function link(userId, of = SERVER) {
  let mine = await openLink(userId, of);
  let trouble = null;
  if (mine && !mine.came) {
    try {
      trouble = await listen(of);
    } catch (err) {
      logger.warn(`[TELEGRAM] what was written to the bot cannot be read: ${err.message}`);
      trouble = 'telegram_no_answer';
    }
    mine = await openLink(userId, of);
  }
  if (!mine) return { state: 'none' };
  if (!mine.came) return { state: 'waiting', ...(trouble && { trouble }) };
  const { name, username } = await whoCame(mine);
  return { state: 'came', name, username };
}

/** The caller says that it is them: the chat, for AlertService to keep. */
async function takeLink(userId, of = SERVER) {
  const { rows } = await getPgPool().query(
    `DELETE FROM telegram_links l USING ${of.table} t
      WHERE l.user_id = $1 AND l.for_watch = $2 AND l.expires_at > NOW() AND l.came IS NOT NULL RETURNING l.*, t.bot_id`,
    [userId, of.forWatch]
  );
  if (!rows[0]) throw refuse(409, 'no_telegram_link', 'nobody came with the code, or it is too late');
  const { chat } = await whoCame(rows[0]);
  return {
    organizationId: rows[0].organization_id,
    language: rows[0].language,
    botId: rows[0].bot_id,
    chat,
    subscription: { endpoint: `telegram:${rows[0].bot_id}:${chat}`, chat, time_zone: rows[0].time_zone }
  };
}

const dropLink = (userId, of = SERVER) =>
  getPgPool().query('DELETE FROM telegram_links WHERE user_id = $1 AND for_watch = $2', [userId, of.forWatch]);

/** Whether Telegram takes the token of the watch, asked from here: the watch says only how many messages were taken. */
async function checkWatchBot() {
  const bot = await row(WATCH);
  if (!bot) return;
  const me = await Telegram.call(await openToken(bot.token, WATCH), 'getMe', {}, fetch);
  if (me.result || me.refused === 401) await takes(bot, Boolean(me.result), WATCH);
}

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
  WATCH,
  WATCH_CAPABILITY,
  openToken,
  checkWatchBot,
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
