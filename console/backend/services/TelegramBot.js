/**
 * This server's own bot on Telegram (ADR 0086): its sealed token, and how somebody links their own chat with it.
 * What is written to a bot is read while a page of the console waits for the code of a link. The one of the server is read all the time
 * while somebody may give it commands or another bot writes to it (BotReader.js, ADR 0103).
 */
const crypto = require('crypto');
const { getPgPool, isPostgres } = require('../db/index');
const { CryptoShreddingService } = require('./CryptoShreddingService');
const EnrollmentService = require('./EnrollmentService');
const MfaSessionService = require('./MfaSessionService');
const { additionsWait } = require('./StandInState');
const Telegram = require('./Telegram');
const logger = require('../utils/logger');
const { forwardAuditEvent, logAuditEvent, recordAuditEvent } = require('../utils/audit');
const { shown } = require('../utils/products');

/**
 * The places of a bot: of the server, and the one that is for the watch alone (ADR 0087), because the watch has to hold the token of
 * its own. A place is one row, found by `row` in `table`, and its links by `links` and `link`. The tokens are sealed for ids that no
 * organisation has. A bot that is made in Telegram is asked for in `making`, and counts while `stands` holds.
 */
const SERVER = {
  table: 'telegram_bot',
  row: ['only_row', true],
  links: 'telegram_links',
  link: ['for_watch', false],
  sealedFor: 'server:telegram',
  forWatch: false
};
const WATCH = {
  table: 'watch_bot',
  row: ['only_row', true],
  links: 'telegram_links',
  link: ['for_watch', true],
  sealedFor: 'server:telegram-watch',
  forWatch: true,
  making: 'telegram_making',
  stands: 'watch_chosen_at = (SELECT chosen_at FROM server_watch)'
};
/** One of the bots of an organisation for other programs (ADR 0102): any number of places more. */
const programs = (id, organizationId) => ({
  id,
  organizationId,
  table: 'bots',
  row: ['id', id],
  links: 'bot_links',
  link: ['bot', id],
  sealedFor: `server:telegram-bot:${id}`,
  forWatch: false,
  making: 'bot_making',
  stands: 'organization_id = $3'
});
/** The next one. It is nowhere until it is put there with a name. */
const oneMore = (organizationId) => programs(`bot-${crypto.randomUUID()}`, organizationId);
const MOST_BOTS = 20;
const MAKINGS = ['telegram_making', 'bot_making'];
const LINK_MINUTES = 10;
/** How many times in a row it reads on, when more was written than it takes at once. */
const MOST_READS = 3;
/** The same after it was not read for a while: what waited is worked off first, because it is judged as old. */
const MOST_READS_LATE = 50;
/** What Telegram is asked for. Only the bot of the server can make another one (ADR 0100). */
const hears = (of) => (of === SERVER ? ['message', 'managed_bot', 'callback_query'] : ['message']);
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
  return (await getPgPool().query(`SELECT * FROM ${of.table} WHERE ${of.row[0]} = $1`, [of.row[1]])).rows[0] ?? null;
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

/** Why a bot cannot be read here: the judge of survival mode has the one of the watch for itself (ADR 0097), or another program does. */
async function whoReads(botId) {
  const { rowCount } = await getPgPool().query(
    'SELECT 1 FROM watch_bot, stand_in WHERE watch_bot.bot_id = $1 AND (stand_in.on_since IS NOT NULL OR stand_in.ending)',
    [botId]
  );
  return rowCount > 0 ? 'telegram_stand_in_reads' : 'telegram_bot_in_use';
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
  if (hook.result?.url) throw refuse(409, await whoReads(id), 'another program reads this bot');
  return { id: String(id), username, token };
}

/** One bot is in one place: whoever steals the watch would have the bot that everything is told with. */
async function mustBeNowhereElse(db, botId, of) {
  const { rowCount } = await db.query(
    `SELECT 1 FROM telegram_bot WHERE bot_id = $1 AND $2 <> 'telegram_bot'
      UNION ALL SELECT 1 FROM watch_bot WHERE bot_id = $1 AND $2 <> 'watch_bot'
      UNION ALL SELECT 1 FROM bots WHERE bot_id = $1 AND id IS DISTINCT FROM $3`,
    [botId, of.table, of.id ?? null]
  );
  if (rowCount > 0) throw refuse(409, 'telegram_same_bot', 'this bot is in use here already');
}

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
  await client.query('LOCK TABLE server_watch, telegram_bot, watch_bot, bots IN SHARE ROW EXCLUSIVE MODE');
  await mustBeNowhereElse(client, id, of);
  const sealed = CryptoShreddingService.wrapDEK(Buffer.from(token), of.sealedFor);
  if (of.id) {
    await placeForPrograms(client, { id, username, sealed, name }, of);
  } else {
    await placeAlone(client, { id, username, sealed, name }, of);
  }
  await recordAuditEvent(client, {
    eventType: 'TELEGRAM_BOT_SET',
    organizationId,
    severity: 'warning',
    actorUserId: actor.id,
    actorUsername: actor.username,
    targetId: username,
    targetType: 'bot',
    message: of.id
      ? `Other programs can write to Telegram with the bot @${username}`
      : of.forWatch
        ? `The device that watches the server can write to Telegram with the bot @${username}`
        : `Alerts can go to Telegram with the bot @${username}`,
    ipAddress
  });
}

/** The bot of the server or of the watch, in the place of the one that was there. */
async function placeAlone(client, { id, username, sealed, name }, of) {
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
  await client.query(`INSERT INTO ${of.table} (bot_id, username, token, name) VALUES ($1, $2, $3, $4)`, [
    id,
    username,
    sealed,
    name ?? (again ? before[0].name : null)
  ]);
  if (of.forWatch) await client.query('UPDATE watch_bot SET watch_chosen_at = $1', [chosen]);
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

const tooMany = () => refuse(409, 'too_many_bots', `at most ${MOST_BOTS} bots in an organisation`);

/** With a name it is one more bot, without one another token for a bot that is there: its keys stay. */
async function placeForPrograms(client, { id, username, sealed, name }, of) {
  if (name) {
    await mustHaveRoom(client, of.organizationId);
    await client.query(
      `INSERT INTO bots (id, organization_id, kind, bot_id, username, token, name) VALUES ($1, $2, 'programs', $3, $4, $5, $6)`,
      [of.id, of.organizationId, id, username, sealed, name]
    );
    return;
  }
  const { rows } = await client.query(
    `UPDATE bots b SET bot_id = $3, username = $4, token = $5, refused_at = NULL, reading_until = NULL, next_update = 0
       FROM (SELECT id, bot_id FROM bots WHERE id = $1 AND organization_id = $2 FOR UPDATE) old
      WHERE b.id = old.id RETURNING old.bot_id`,
    [of.id, of.organizationId, id, username, sealed]
  );
  if (!rows[0]) throw refuse(404, 'no_telegram_bot', 'there is no bot');
  await client.query('DELETE FROM bot_links WHERE bot = $1', [of.id]);
  // Another bot cannot write into the chats of the first. For the same one, what waited for a token that works goes out now.
  if (rows[0].bot_id !== id) await client.query('DELETE FROM bot_chats WHERE bot = $1', [of.id]);
  else await client.query('UPDATE bot_queue SET next_at = NOW(), tries = 0 WHERE bot = $1', [of.id]);
}

async function mustHaveRoom(db, organizationId) {
  if ((await countFor(db, organizationId)) >= MOST_BOTS) throw tooMany();
}

const countFor = async (db, organizationId) =>
  (await db.query('SELECT COUNT(*)::int AS n FROM bots WHERE organization_id = $1', [organizationId])).rows[0].n;

/** Puts a bot in a place, or gives the same one its new token. The caller's own password was checked before. `name` with one more. */
async function set(token, organizationId, actor, { proof, replace = false, name, ipAddress }, of = SERVER) {
  const bot = await whose(token);
  // Before the question: no yes makes this right.
  await mustBeNowhereElse(getPgPool(), bot.id, of);
  if (!replace) await askBeforeOther(bot, of);
  const prepared = await MfaSessionService.prepareFreshProof(actor.id);
  await EnrollmentService.transaction(async (client) => {
    await mustRunIt(client, actor);
    await spendProof(client, actor, prepared, proof);
    await place(client, { ...bot, name }, organizationId, actor, ipAddress, of);
  });
}

/** Another name for it, here and above its chats. Answers whether Telegram took the name too. */
async function rename(name, organizationId, actor, ipAddress, of = SERVER) {
  const { bot, audit } = await EnrollmentService.transaction(async (client) => {
    await mustRunIt(client, actor);
    const { rows } = await client.query(
      `UPDATE ${of.table} SET name = $1 WHERE ${of.row[0]} = $2 RETURNING username, token`,
      [name, of.row[1]]
    );
    if (!rows[0]) throw refuse(404, 'no_telegram_bot', 'there is no bot');
    return {
      bot: rows[0],
      audit: await recordAuditEvent(client, {
        eventType: 'TELEGRAM_BOT_NAMED',
        organizationId,
        severity: 'info',
        actorUserId: actor.id,
        actorUsername: actor.username,
        targetId: rows[0].username,
        targetType: 'bot',
        message: `The bot @${rows[0].username} is called ${name}`,
        ipAddress
      })
    };
  });
  forwardAuditEvent(audit);
  return Boolean((await Telegram.call(await openToken(bot.token, of), 'setMyName', { name }, fetch)).result);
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
 * Begins to make a bot from the bot of the server: the address that opens the form in Telegram. Counts only for the Telegram
 * account that the caller linked with the server, for ten minutes, and for the device that watches now or the organisation.
 */
async function startMaking(name, actor, { proof }, of = WATCH) {
  const bot = await row();
  if (!bot) throw refuse(404, 'no_telegram_bot', 'there is no bot');
  if (!(await numberOf(actor.id))) throw refuse(409, 'telegram_link_first', 'your own Telegram is not linked yet');
  if (of.id) await mustHaveRoom(getPgPool(), of.organizationId);
  const bound = of.id ? ['organization_id', of.organizationId] : ['watch_chosen_at', await writingWatch(getPgPool())];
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
    // One at a time for a person, or nobody could say which of the two a new bot is for.
    for (const table of MAKINGS) {
      await client.query(`DELETE FROM ${table} WHERE user_id = $1 OR expires_at < NOW()`, [actor.id]);
    }
    await client.query(
      `INSERT INTO ${of.making} (user_id, name, maker_id, ${bound[0]}, expires_at)
       VALUES ($1, $2, $3, $4, NOW() + INTERVAL '${LINK_MINUTES} minutes')`,
      [actor.id, name, bot.bot_id, bound[1]]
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
    MAKINGS.map(
      (table) =>
        `SELECT user_id, '${table}' AS making FROM ${table} WHERE maker_id = $1 AND bot_id IS NULL AND expires_at > NOW()`
    ).join(' UNION ALL '),
    [maker.bot_id]
  );
  for (const { user_id: userId, making: table } of rows) {
    if ((await numberOf(userId)) !== user.id) continue;
    await getPgPool().query(`UPDATE ${table} SET bot_id = $1, username = $2 WHERE user_id = $3 AND bot_id IS NULL`, [
      bot.id,
      bot.username,
      userId
    ]);
    return;
  }
}

async function openMaking(userId, of) {
  const { rows } = await getPgPool().query(`SELECT * FROM ${of.making} WHERE user_id = $1 AND expires_at > NOW()`, [
    userId
  ]);
  return rows[0];
}

/** How far the new bot is: { state: 'none' | 'waiting' | 'came', username, trouble }. Asking is what makes the bot of the server listen. */
async function making(userId, of = WATCH) {
  let mine = await openMaking(userId, of);
  let trouble = null;
  if (mine && !mine.bot_id) {
    try {
      trouble = await listen(SERVER);
    } catch (err) {
      logger.warn(`[TELEGRAM] what was written to the bot cannot be read: ${err.message}`);
      trouble = 'telegram_no_answer';
    }
    mine = await openMaking(userId, of);
  }
  if (!mine) return { state: 'none' };
  if (!mine.bot_id) return { state: 'waiting', ...(trouble && { trouble }) };
  return { state: 'came', username: mine.username };
}

/** The caller says that it is the one: fetches its token from Telegram and puts the bot in its place. No page ever sees the token. */
async function takeMade(organizationId, actor, ipAddress, replace = false, of = WATCH) {
  const mine = await openMaking(actor.id, of);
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
  if (!replace) await askBeforeOther(bot, of);
  await EnrollmentService.transaction(async (client) => {
    await mustRunIt(client, actor);
    const { rowCount } = await client.query(
      `DELETE FROM ${of.making} WHERE user_id = $1 AND bot_id = $2 AND expires_at > NOW() AND ${of.stands}`,
      [actor.id, mine.bot_id, ...(of.id ? [organizationId] : [])]
    );
    if (rowCount === 0) throw refuse(409, 'telegram_making_over', 'it was asked for something else, or it is too late');
    await place(client, { ...bot, name: mine.name }, organizationId, actor, ipAddress, of);
  });
}

const dropMaking = (userId, of = WATCH) => getPgPool().query(`DELETE FROM ${of.making} WHERE user_id = $1`, [userId]);

/** Forgets the bot of the server or the watch and every chat linked with it. */
async function remove(organizationId, actor, ipAddress, of = SERVER) {
  const username = await EnrollmentService.transaction(async (client) => {
    for (const table of MAKINGS) await client.query(`DELETE FROM ${table}`);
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
  await getPgPool().query(`DELETE FROM ${of.links} WHERE expires_at < NOW()`);
  await getPgPool().query(
    `INSERT INTO ${of.links} (user_id, organization_id, code_hash, language, time_zone, ${of.link[0]}, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW() + INTERVAL '${LINK_MINUTES} minutes')
     ON CONFLICT (user_id) DO UPDATE SET organization_id = $2, code_hash = $3, language = $4, time_zone = $5, ${of.link[0]} = $6,
       came = NULL, expires_at = EXCLUDED.expires_at`,
    [userId, organizationId, hashOf(code), language, timeZone, of.link[1]]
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
    `SELECT organization_id, language FROM ${of.links}
      WHERE code_hash = $1 AND ${of.link[0]} = $2 AND came IS NULL AND expires_at > NOW()`,
    [hashOf(code), of.link[1]]
  );
  if (!rows[0]) return;
  const who = JSON.stringify({ chat, ...nameOf(from) });
  const { rowCount } = await pool.query(`UPDATE ${of.links} SET came = $1 WHERE code_hash = $2 AND came IS NULL`, [
    await CryptoShreddingService.sealForOrg(rows[0].organization_id, who),
    hashOf(code)
  ]);
  if (rowCount === 1) await Telegram.write(token, chat, COME_BACK[rows[0].language], rows[0].language, fetch);
}

/** One update. What somebody asks the bot of the server for, or another bot tells it, is for those who know about that (ADR 0103). */
async function heard(bot, token, { message, managed_bot: made, callback_query: press }, of, late) {
  // In a private chat both numbers are of whoever writes.
  const alone = message?.chat?.type === 'private' && message.chat.id === message.from?.id;
  const [, code] = START.exec(message?.text) ?? [];
  if (code && alone && !message.from.is_bot) return came(token, code, message.chat.id, message.from, of);
  if (of !== SERVER) return;
  if (made) return wasMade(bot, made);
  if (alone && message.from.is_bot) return require('./BotSenders').heard(message);
  if (alone) return require('./BotCommands').heard(bot, message, { late });
  if (press) return require('./BotCommands').pressed(bot, press);
}

/**
 * Reads what was written to the bot, for up to `waits` seconds until something is: { busy } while another one reads, { trouble } with
 * what stands in the way, or {}. Whoever reads has the row for 40 seconds, longer than Telegram may take, and asks for it again
 * before each part of the work. The place moves on after the work, so a stop loses nothing.
 *
 * While somebody else commands and what was closed there is not known here (ADR 0097), what is written to the bot of the server waits
 * at Telegram: it may be of somebody who was blocked.
 */
async function read(of, waits = 0) {
  if (of === SERVER && additionsWait()) return { busy: true };
  const pool = getPgPool();
  const { rows } = await pool.query(
    // After a quiet week Telegram goes on from any number, also a lower one, so where it was counts for a day only. Telegram
    // itself knows what was taken before, and keeps the rest no longer than that. A time far ahead is of a clock that was wrong.
    `UPDATE ${of.table} t SET reading_until = NOW() + INTERVAL '40 seconds',
            next_update = CASE WHEN was.reading_until > NOW() - INTERVAL '1 day' THEN was.next_update ELSE 0 END
       FROM (SELECT * FROM ${of.table} WHERE ${of.row[0]} = $1 FOR UPDATE) was
      WHERE t.${of.row[0]} = $1 AND (was.reading_until BETWEEN NOW() AND NOW() + INTERVAL '2 minutes') IS NOT TRUE
      RETURNING t.*, t.reading_until::text AS mine,
                (was.reading_until > NOW() - INTERVAL '2 minutes') IS NOT TRUE AS late`,
    [of.row[1]]
  );
  const bot = rows[0];
  if (!bot) return { busy: true };
  let { mine } = bot;
  let next = bot.next_update;
  const keep = async (time) => {
    const kept = await pool.query(
      `UPDATE ${of.table} SET reading_until = clock_timestamp() + $1 * INTERVAL '1 second', next_update = $2
        WHERE token = $3 AND reading_until = $4::timestamptz RETURNING reading_until::text AS mine`,
      [time, next, bot.token, mine]
    );
    mine = kept.rows[0]?.mine;
    return Boolean(mine);
  };
  try {
    const token = await openToken(bot.token, of);
    for (let i = 0; i < (bot.late ? MOST_READS_LATE : MOST_READS); i++) {
      const wait = i === 0 ? waits : 0;
      const { result, refused } = await Telegram.call(
        token,
        'getUpdates',
        { offset: Number(next), limit: Telegram.AT_ONCE, timeout: wait, allowed_updates: hears(of) },
        fetch,
        wait
      );
      if (!Array.isArray(result)) {
        if (refused === 401) await takes(bot, false, of);
        return {
          trouble:
            refused === 409
              ? await whoReads(bot.bot_id)
              : refused === 401
                ? 'telegram_token_refused'
                : 'telegram_no_answer'
        };
      }
      for (const update of result) {
        if (!(await keep(40))) return { busy: true };
        try {
          await heard(bot, token, update, of, bot.late);
        } catch (err) {
          // Never the text. One that cannot be worked on must not come again for ever.
          logger.warn(`[TELEGRAM] something written to the bot was passed over: ${err.message}`);
        }
        next = String(update.update_id + 1);
      }
      if (result.length < Telegram.AT_ONCE) break;
    }
    await takes(bot, true, of);
    return {};
  } finally {
    if (mine) await keep(1);
  }
}

/** Reads once for a page. Answers with what stands in the way, if anything does: another one that reads does not, it hears the same. */
const listen = async (of) => (await read(of)).trouble ?? null;

async function openLink(userId, of) {
  const { rows } = await getPgPool().query(
    `SELECT * FROM ${of.links} WHERE user_id = $1 AND ${of.link[0]} = $2 AND expires_at > NOW()`,
    [userId, of.link[1]]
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
    `DELETE FROM ${of.links} l USING ${of.table} t
      WHERE l.user_id = $1 AND l.${of.link[0]} = $2 AND t.${of.row[0]} = $3 AND l.expires_at > NOW() AND l.came IS NOT NULL
      RETURNING l.*, t.bot_id`,
    [userId, of.link[1], of.row[1]]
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
  getPgPool().query(`DELETE FROM ${of.links} WHERE user_id = $1 AND ${of.link[0]} = $2`, [userId, of.link[1]]);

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

/** Asks Telegram for one thing with the bot of the server. */
async function ask(method, body) {
  const bot = await row();
  return bot ? Telegram.call(await openToken(bot.token), method, body, fetch) : { refused: 0 };
}

/** One text through a bot to one of its chats, and what became of it. */
async function say(of, chat, text, language, more) {
  const bot = await row(of);
  if (!bot) return 'gone';
  const outcome = await Telegram.deliver(await openToken(bot.token, of), chat, text, language, fetch, more);
  if (outcome === 'sent') await takes(bot, true, of);
  if (outcome === 'refused') await takes(bot, false, of);
  return outcome === 'refused' ? 'failed' : outcome;
}

/**
 * One text to a chat of the bot of the server, in the topic called `name`: { outcome, topic }. `keep` writes a new topic down before
 * anything is sent there. Where the person or the bot has no topics it goes into the chat as it is.
 */
async function sayInTopic(chat, text, language, more, { name, topic, keep }) {
  const bot = await row();
  if (!bot) return 'failed';
  let place = topic;
  if (!place) {
    const made = await Telegram.call(await openToken(bot.token), 'createForumTopic', { chat_id: chat, name }, fetch);
    // No answer, or a pause: later, or the first messages would stand elsewhere than the next.
    if (made.refused === 0 || made.refused === 429) return 'failed';
    place = made.result?.message_thread_id ?? null;
    if (place) await keep(place);
  }
  const outcome = await say(SERVER, chat, text, language, { ...more, ...(place && { message_thread_id: place }) });
  if (outcome !== 'unfit' || !place) return outcome;
  // The topic is gone, or it is the text: without a topic it shows which.
  const plain = await say(SERVER, chat, text, language, more);
  if (plain === 'sent') await keep(null);
  return plain;
}

/** Seals the tokens of the bots for programs with the new key of the server: some are not used for months. */
async function sealAgain() {
  for (const bot of (await getPgPool().query('SELECT id, organization_id, token FROM bots WHERE token IS NOT NULL'))
    .rows) {
    try {
      await openToken(bot.token, programs(bot.id, bot.organization_id));
    } catch (err) {
      logger.warn(`[TELEGRAM] the token of ${bot.id} cannot be opened: ${err.message}`);
    }
  }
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
  SERVER,
  WATCH,
  WATCH_CAPABILITY,
  programs,
  oneMore,
  mustRunIt,
  spendProof,
  openToken,
  read,
  listen,
  ask,
  row,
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
  say,
  sayInTopic,
  numberOf,
  mustHaveRoom,
  sealAgain,
  hint,
  /** For tests: what takes the place of Telegram. */
  setFetch: (instead) => {
    fetch = instead || undefined;
  }
};
