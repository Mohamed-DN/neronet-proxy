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
/** What Telegram is asked for. Only the bot of the server can make another one (ADR 0100). */
const HEARS = { false: ['message', 'managed_bot'], true: ['message'] };
const USERNAME = /^\w{5,64}$/;
const START = /^\/start ([A-Za-z0-9_-]{22})$/;
const COME_BACK = {
  en: shown('To finish connecting, confirm in NeroNet.'),
  it: shown('Per completare la connessione, conferma in NeroNet.')
};

/** What the bot of the watch says of an alert of the server. */
const THERE_IS_ONE = {
  en: shown('New alert. Open NeroNet for details.'),
  it: shown('Nuovo avviso. Apri NeroNet per i dettagli.')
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
  return bot && { username: bot.username, name: bot.name, refused: Boolean(bot.refused_at) };
}

/** Which bot a token belongs to, once Telegram knows it and nobody else reads it. */
async function whose(token) {
  const me = await Telegram.call(token, 'getMe', {}, fetch);
  if (me.refused === 401) throw refuse(400, 'telegram_token_refused', 'Telegram does not know this token');
  if (!me.result) throw refuse(502, 'telegram_no_answer', 'Telegram does not answer this server');
  const { id, username } = me.result;
  if (String(id) !== token.split(':')[0] || !USERNAME.test(username)) {
    throw refuse(502, 'telegram_no_answer', 'Telegram gave an answer that is none');
  }
  // Another program gets what is written to this bot: a link would never arrive here.
  const hook = await Telegram.call(token, 'getWebhookInfo', {}, fetch);
  if (hook.result?.url) throw refuse(409, 'telegram_bot_in_use', 'another program reads this bot');
  return { id: String(id), username, token };
}

const sameBot = () => refuse(409, 'telegram_same_bot', 'the server and the watch need a bot each');

async function mustRunIt(client, actor) {
  const { rows } = await client.query('SELECT role, status FROM users WHERE id = $1 FOR UPDATE', [actor.id]);
  if (rows[0]?.role !== 'super-admin' || rows[0].status !== 'active') {
    throw refuse(403, 'administrators_only', 'Only an administrator of the platform can do this');
  }
}

async function spendProof(client, actor, prepared, proof) {
  const shown = await MfaSessionService.applyFreshProof(client, actor.id, prepared, proof);
  if (shown !== 'ok') throw refuse(400, `second_factor_${shown}`, 'A code of your own authenticator is needed');
}

/** When the device that watches was chosen, if it can write to Telegram. */
async function writingWatch(db) {
  const { rows } = await db.query(
    `SELECT w.chosen_at::text FROM server_watch w JOIN nodes n ON n.id = w.node_id
      WHERE w.ended_at IS NULL AND $1 = ANY(n.node_capabilities)`,
    [WATCH_CAPABILITY]
  );
  if (!rows[0]) throw refuse(409, 'watch_cannot_write', 'no device watches that can write to Telegram');
  return rows[0].chosen_at;
}

/** Puts a bot in its place. */
async function place(client, { id, username, token, name = null }, organizationId, actor, ipAddress, of) {
  // In the order in which choosing a watch takes them.
  await client.query('LOCK TABLE server_watch, telegram_bot, watch_bot IN SHARE ROW EXCLUSIVE MODE');
  // Whoever steals the watch would have the bot that everything is told with.
  const { rowCount: same } = await client.query(
    `SELECT 1 FROM ${(of.forWatch ? SERVER : WATCH).table} WHERE bot_id = $1`,
    [id]
  );
  if (same > 0) throw sameBot();
  const chosen = of.forWatch ? await writingWatch(client) : null;
  const { rows: before } = await client.query(`DELETE FROM ${of.table} RETURNING bot_id, name`);
  const again = before[0]?.bot_id === id;
  await client.query('DELETE FROM telegram_links WHERE for_watch = $1', [of.forWatch]);
  // Another bot cannot write into the chats of the first.
  if (of.forWatch) {
    await client.query('DELETE FROM watch_chats WHERE bot_id <> $1', [id]);
  } else if (before[0] && !again) {
    await client.query("DELETE FROM alert_browsers WHERE way = 'telegram'");
  }
  const sealed = CryptoShreddingService.wrapDEK(Buffer.from(token), of.sealedFor);
  await client.query(`INSERT INTO ${of.table} (bot_id, username, token, name) VALUES ($1, $2, $3, $4)`, [
    id,
    username,
    sealed,
    name ?? (again ? before[0].name : null)
  ]);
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
}

/** Another bot stands in the place: it goes, with every chat linked to it, only after a yes. */
async function askBeforeOther(bot, of) {
  const now = await row(of);
  if (now && now.bot_id !== bot.id) {
    throw Object.assign(refuse(409, 'telegram_other_bot', 'another bot is in this place'), {
      bots: { now: now.username, next: bot.username }
    });
  }
}

/** Gives a bot to the server or the watch, or the same one its new token. The caller's own password was checked before. */
async function set(token, organizationId, actor, { proof, replace = false, ipAddress }, of = SERVER) {
  const bot = await whose(token);
  // Before the question: no yes makes this right.
  if ((await row(of.forWatch ? SERVER : WATCH))?.bot_id === bot.id) throw sameBot();
  if (!replace) await askBeforeOther(bot, of);
  const prepared = await MfaSessionService.prepareFreshProof(actor.id);
  await EnrollmentService.transaction(async (client) => {
    await mustRunIt(client, actor);
    await spendProof(client, actor, prepared, proof);
    await place(client, bot, organizationId, actor, ipAddress, of);
  });
}

/** Another name for it, here and above its chats. Answers whether Telegram took the name too. */
async function rename(name, organizationId, actor, ipAddress, of = SERVER) {
  const { rows } = await getPgPool().query(`UPDATE ${of.table} SET name = $1 RETURNING username, token`, [name]);
  if (!rows[0]) throw refuse(404, 'no_telegram_bot', 'there is no bot');
  await logAuditEvent({
    eventType: 'TELEGRAM_BOT_NAMED',
    organizationId,
    severity: 'info',
    actorUserId: actor.id,
    actorUsername: actor.username,
    targetId: rows[0].username,
    targetType: 'bot',
    message: `The bot @${rows[0].username} is called ${name}`,
    ipAddress
  });
  return Boolean((await Telegram.call(await openToken(rows[0].token, of), 'setMyName', { name }, fetch)).result);
}

/** The number of somebody at Telegram, known from the chat that they linked with the server: a private chat has the number of the person. */
async function numberOf(userId) {
  const { rows } = await getPgPool().query(
    "SELECT organization_id, subscription FROM alert_browsers WHERE user_id = $1 AND way = 'telegram'",
    [userId]
  );
  if (!rows[0]) return null;
  return JSON.parse(await CryptoShreddingService.openForOrg(rows[0].organization_id, rows[0].subscription)).chat;
}

/** "Oracle bot" becomes oracle_k3x9a_bot. The person can change it there, and only one bot in the world has each. */
function usernameFor(name) {
  const plain = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .replace(/bot$/, '');
  const start = /^[a-z]/.test(plain) ? plain.slice(0, 16) : 'alerts';
  return `${start}_${crypto.randomBytes(3).toString('hex')}_bot`;
}

/**
 * Begins to make the bot of the watch from the bot of the server: the address that opens the form in Telegram. Counts only
 * for the Telegram account that the caller linked with the server, for ten minutes, and for the device that watches now.
 */
async function startMaking(name, actor, { proof }) {
  const bot = await row();
  if (!bot) throw refuse(404, 'no_telegram_bot', 'there is no bot');
  if (!(await numberOf(actor.id))) throw refuse(409, 'telegram_link_first', 'your own Telegram is not linked yet');
  const chosen = await writingWatch(getPgPool());
  const { result, refused } = await Telegram.call(await openToken(bot.token), 'getMe', {}, fetch);
  if (refused === 401) throw refuse(400, 'telegram_token_refused', 'Telegram does not know the token of the bot');
  if (!result) throw refuse(502, 'telegram_no_answer', 'Telegram does not answer this server');
  if (result.can_manage_bots !== true) throw refuse(409, 'telegram_may_not_make', 'the bot may not make others');
  // Telegram tells of a new bot only once it was asked for that.
  const trouble = await listen(SERVER);
  if (trouble) throw refuse(502, trouble, 'the bot cannot be read');

  const prepared = await MfaSessionService.prepareFreshProof(actor.id);
  await EnrollmentService.transaction(async (client) => {
    await mustRunIt(client, actor);
    await spendProof(client, actor, prepared, proof);
    await client.query('DELETE FROM telegram_making WHERE user_id = $1 OR expires_at < NOW()', [actor.id]);
    await client.query(
      `INSERT INTO telegram_making (user_id, name, maker_id, watch_chosen_at, expires_at)
       VALUES ($1, $2, $3, $4, NOW() + INTERVAL '${LINK_MINUTES} minutes')`,
      [actor.id, name, bot.bot_id, chosen]
    );
  });
  return { url: `https://t.me/newbot/${bot.username}/${usernameFor(name)}?name=${encodeURIComponent(name)}` };
}

/**
 * Telegram tells of a bot that this one manages: made now, or with another token or owner. It says neither which nor when, so
 * one bot counts for one request, and the person confirms it by its name.
 */
async function wasMade(maker, { user, bot } = {}) {
  if (!Number.isSafeInteger(user?.id) || !Number.isSafeInteger(bot?.id) || !USERNAME.test(bot.username)) return;
  const { rows } = await getPgPool().query(
    'SELECT user_id FROM telegram_making WHERE maker_id = $1 AND bot_id IS NULL AND expires_at > NOW()',
    [maker.bot_id]
  );
  for (const { user_id: userId } of rows) {
    if ((await numberOf(userId)) !== user.id) continue;
    await getPgPool().query(
      'UPDATE telegram_making SET bot_id = $1, username = $2 WHERE user_id = $3 AND bot_id IS NULL',
      [bot.id, bot.username, userId]
    );
    return;
  }
}

async function openMaking(userId) {
  const { rows } = await getPgPool().query('SELECT * FROM telegram_making WHERE user_id = $1 AND expires_at > NOW()', [
    userId
  ]);
  return rows[0];
}

/** How far the new bot is: { state: 'none' | 'waiting' | 'came', username, trouble }. Asking is what makes the bot of the server listen. */
async function making(userId) {
  let mine = await openMaking(userId);
  let trouble = null;
  if (mine && !mine.bot_id) {
    try {
      trouble = await listen(SERVER);
    } catch (err) {
      logger.warn(`[TELEGRAM] what was written to the bot cannot be read: ${err.message}`);
      trouble = 'telegram_no_answer';
    }
    mine = await openMaking(userId);
  }
  if (!mine) return { state: 'none' };
  if (!mine.bot_id) return { state: 'waiting', ...(trouble && { trouble }) };
  return { state: 'came', username: mine.username };
}

/** The caller says that it is the one: fetches its token from Telegram and puts the bot in its place. No page ever sees the token. */
async function takeMade(organizationId, actor, ipAddress, replace = false) {
  const mine = await openMaking(actor.id);
  const maker = await row();
  if (!mine?.bot_id || maker?.bot_id !== mine.maker_id) {
    throw refuse(409, 'telegram_making_over', 'no bot was made, or it is too late');
  }
  const { result } = await Telegram.call(
    await openToken(maker.token),
    'getManagedBotToken',
    { user_id: Number(mine.bot_id) },
    fetch
  );
  if (typeof result !== 'string') throw refuse(502, 'telegram_no_answer', 'Telegram does not give the token');
  const bot = await whose(result);
  if (bot.id !== mine.bot_id) throw refuse(502, 'telegram_no_answer', 'Telegram gave the token of another bot');
  if (!replace) await askBeforeOther(bot, WATCH);
  await EnrollmentService.transaction(async (client) => {
    await mustRunIt(client, actor);
    const { rowCount } = await client.query(
      `DELETE FROM telegram_making WHERE user_id = $1 AND bot_id = $2 AND expires_at > NOW()
          AND watch_chosen_at = (SELECT chosen_at FROM server_watch)`,
      [actor.id, mine.bot_id]
    );
    if (rowCount === 0) throw refuse(409, 'telegram_making_over', 'another device watches now, or it is too late');
    await place(client, { ...bot, name: mine.name }, organizationId, actor, ipAddress, WATCH);
  });
}

const dropMaking = (userId) => getPgPool().query('DELETE FROM telegram_making WHERE user_id = $1', [userId]);

/** Forgets the bot and every chat linked with it. */
async function remove(organizationId, actor, ipAddress, of = SERVER) {
  const username = await EnrollmentService.transaction(async (client) => {
    await client.query('DELETE FROM telegram_making');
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
        { offset: Number(next), limit: Telegram.AT_ONCE, timeout: 0, allowed_updates: HEARS[of.forWatch] },
        fetch
      );
      if (!Array.isArray(result)) {
        if (refused === 401) await takes(bot, false, of);
        return { 401: 'telegram_token_refused', 409: 'telegram_bot_in_use' }[refused] ?? 'telegram_no_answer';
      }
      for (const { update_id: id, message, managed_bot: made } of result) {
        next = String(id + 1);
        const [, code] = START.exec(message?.text) ?? [];
        // In a private chat both numbers are of the person.
        if (code && message.chat?.type === 'private' && message.chat.id === message.from?.id) {
          await came(token, code, message.chat.id, message.from, of);
        }
        if (made && !of.forWatch) await wasMade(bot, made);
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

/**
 * Says through the bot of the watch that there is an alert, to whoever asked for that. Never which: the device outside has the
 * token too, and with it one can read again and delete what a bot has written.
 */
async function hint(userId) {
  const { rows } = await getPgPool().query(
    `SELECT c.organization_id, c.chat, c.language, t.token, t.refused_at
       FROM watch_chats c JOIN watch_bot t ON t.bot_id = c.bot_id JOIN users u ON u.id = c.user_id
      WHERE c.user_id = $1 AND c.doubled AND u.role = 'super-admin' AND u.status = 'active'`,
    [userId]
  );
  if (!rows[0]) return;
  const { organization_id: organizationId, chat: sealed, language, ...bot } = rows[0];
  const chat = Number(await CryptoShreddingService.openForOrg(organizationId, sealed));
  const outcome = await Telegram.write(
    await openToken(bot.token, WATCH),
    chat,
    THERE_IS_ONE[language],
    language,
    fetch
  );
  if (outcome === 'sent') await takes(bot, true, WATCH);
  if (outcome === 'refused') await takes(bot, false, WATCH);
  if (outcome === 'gone') await getPgPool().query('DELETE FROM watch_chats WHERE user_id = $1', [userId]);
}

module.exports = {
  WATCH,
  WATCH_CAPABILITY,
  openToken,
  checkWatchBot,
  view,
  set,
  rename,
  startMaking,
  making,
  takeMade,
  dropMaking,
  remove,
  startLink,
  link,
  takeLink,
  dropLink,
  tell,
  hint,
  /** For tests: what takes the place of Telegram. */
  setFetch: (instead) => {
    fetch = instead || undefined;
  }
};
