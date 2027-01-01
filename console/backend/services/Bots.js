/**
 * Bots for other programs (ADR 0102): made by who runs the platform, each for one organisation, and heard by those who run that
 * one and linked their own chat. How a bot is put in its place, named, made and linked is in TelegramBot.js, as for the bot of the server.
 */
const crypto = require('node:crypto');
const { getPgPool } = require('../db/index');
const { wordsOf } = require('./alertWords');
const BotMessages = require('./BotMessages');
const { WORKS } = require('./ConnectKeys');
const { CryptoShreddingService } = require('./CryptoShreddingService');
const EnrollmentService = require('./EnrollmentService');
const MfaSessionService = require('./MfaSessionService');
const TelegramBot = require('./TelegramBot');
const { forwardAuditEvent, logAuditEvent, recordAuditEvent } = require('../utils/audit');

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });
const noBot = () => refuse(404, 'no_telegram_bot', 'there is no bot');

const runs = async (db, userId, organizationId) =>
  (await db.query('SELECT runs_organisation($1, $2) AS runs', [userId, organizationId])).rows[0].runs;

/** Whether the caller linked their own chat with the bot of the server. */
const HOME_CHAT = "EXISTS (SELECT 1 FROM alert_browsers a WHERE a.user_id = $2 AND a.way = 'telegram')";

/** The bots of an organisation, or one of them. `linked` and `failed` are about who asks. */
async function list(organizationId, userId, id = null) {
  const { rows } = await getPgPool().query(
    `SELECT b.id, b.name, b.username, b.token IS NULL AS through_home, b.sender_name, b.links, b.refused_at IS NOT NULL AS refused,
            c.bot IS NOT NULL AND (b.token IS NOT NULL OR ${HOME_CHAT}) AS linked,
            c.failed_at IS NOT NULL AS failed,
            (SELECT COUNT(*)::int FROM connect_keys k WHERE k.tell_bot_id = b.id AND ${WORKS}) AS keys
       FROM bots b LEFT JOIN bot_chats c ON c.bot = b.id AND c.user_id = $2
      WHERE b.organization_id = $1 AND ($3::text IS NULL OR b.id = $3)
      ORDER BY LOWER(b.name), b.id`,
    [organizationId, userId, id]
  );
  return rows;
}

async function overview(organizationId, user) {
  return {
    bots: await list(organizationId, user.id),
    may_manage: user.role === 'super-admin',
    may_link: await runs(getPgPool(), user.id, organizationId)
  };
}

async function one(organizationId, userId, id) {
  const [bot] = await list(organizationId, userId, id);
  if (!bot) throw noBot();
  return bot;
}

async function throughHome(organizationId, id) {
  const { rows } = await getPgPool().query(
    'SELECT token IS NULL AS home FROM bots WHERE id = $1 AND organization_id = $2',
    [id, organizationId]
  );
  if (!rows[0]) throw noBot();
  return rows[0].home;
}

/** The place of a bot, if it is one of this organisation and has a token of its own. */
async function placeOf(organizationId, id) {
  if (await throughHome(organizationId, id)) {
    throw refuse(409, 'through_home', 'these programs write through the bot of the server');
  }
  return TelegramBot.programs(id, organizationId);
}

/**
 * Programs that write through the bot of the server, under a name of their own (ADR 0102). It gives nothing away yet: that takes a key.
 * Whoever adds them hears them, once their chat is linked.
 */
async function createThroughHome(organizationId, name, actor, ipAddress) {
  const id = `bot-${crypto.randomUUID()}`;
  const audit = await EnrollmentService.transaction(async (client) => {
    await TelegramBot.mustRunIt(client, actor);
    await client.query('LOCK TABLE telegram_bot, bots IN SHARE ROW EXCLUSIVE MODE');
    if ((await client.query('SELECT 1 FROM telegram_bot')).rowCount === 0) throw noBot();
    await TelegramBot.mustHaveRoom(client, organizationId);
    await client.query("INSERT INTO bots (id, organization_id, kind, name) VALUES ($1, $2, 'programs', $3)", [
      id,
      organizationId,
      name
    ]);
    if (await runs(client, actor.id, organizationId)) await hear(client, id, actor.id);
    return recordAuditEvent(client, {
      eventType: 'TELEGRAM_BOT_SET',
      organizationId,
      severity: 'warning',
      actorUserId: actor.id,
      actorUsername: actor.username,
      targetId: id,
      targetType: 'bot',
      message: `Other programs can write to Telegram through the bot of the server, as ${name}`,
      ipAddress
    });
  });
  forwardAuditEvent(audit);
  return one(organizationId, actor.id, id);
}

/** This person hears the programs in the chat that they linked with the bot of the server. */
const hear = (client, id, userId) =>
  client.query(
    `INSERT INTO bot_chats (bot, user_id, language)
     SELECT $1::text, $2::text, COALESCE((SELECT language FROM alert_browsers WHERE user_id = $2 AND way = 'telegram' LIMIT 1), 'en')
     ON CONFLICT (bot, user_id) DO UPDATE SET failed_at = NULL`,
    [id, userId]
  );

/** The caller wants to hear programs that write through the bot of the server. */
async function join(organizationId, id, actor, ipAddress) {
  if (!(await throughHome(organizationId, id))) throw refuse(409, 'own_bot', 'this bot has a chat of its own');
  await EnrollmentService.transaction(async (client) => {
    await mustRun(client, organizationId, actor.id);
    const { rowCount } = await client.query("SELECT 1 FROM alert_browsers WHERE user_id = $1 AND way = 'telegram'", [
      actor.id
    ]);
    if (rowCount === 0) throw refuse(409, 'telegram_link_first', 'no chat is linked with the bot of the server');
    if ((await client.query('SELECT 1 FROM bots WHERE id = $1 FOR SHARE', [id])).rowCount === 0) throw noBot();
    await hear(client, id, actor.id);
  });
  await auditChat(organizationId, actor, 'TELEGRAM_CHAT_LINKED', id, ipAddress);
  return tryIt(organizationId, id, actor.id);
}

/** Another name, and whether addresses are passed on. `renamed_there` is false when Telegram did not take the name. */
async function change(organizationId, id, { name, links }, actor, ipAddress) {
  const home = await throughHome(organizationId, id);
  const before = await one(organizationId, actor.id, id);
  if (links !== undefined && links !== before.links) {
    const audit = await EnrollmentService.transaction(async (client) => {
      await TelegramBot.mustRunIt(client, actor);
      await client.query('UPDATE bots SET links = $2 WHERE id = $1', [id, links]);
      return recordAuditEvent(client, {
        eventType: 'TELEGRAM_BOT_NAMED',
        organizationId,
        severity: 'info',
        actorUserId: actor.id,
        actorUsername: actor.username,
        targetId: id,
        targetType: 'bot',
        message: `Links in what programs write as ${before.name} are ${links ? 'passed on' : 'left out'}`,
        ipAddress
      });
    });
    forwardAuditEvent(audit);
  }
  let there = true;
  if (name !== before.name && !home) {
    there = await TelegramBot.rename(name, organizationId, actor, ipAddress, TelegramBot.programs(id, organizationId));
  } else if (name !== before.name) {
    const audit = await EnrollmentService.transaction(async (client) => {
      await TelegramBot.mustRunIt(client, actor);
      await client.query('UPDATE bots SET name = $2 WHERE id = $1', [id, name]);
      // A topic is called what it was called when it was made: the next message makes another.
      await client.query('UPDATE bot_chats SET topic = NULL WHERE bot = $1', [id]);
      return recordAuditEvent(client, {
        eventType: 'TELEGRAM_BOT_NAMED',
        organizationId,
        severity: 'info',
        actorUserId: actor.id,
        actorUsername: actor.username,
        targetId: id,
        targetType: 'bot',
        message: `The programs that wrote to Telegram as ${before.name} write as ${name}`,
        ipAddress
      });
    });
    forwardAuditEvent(audit);
  }
  return { ...(await one(organizationId, actor.id, id)), renamed_there: there };
}

async function create(organizationId, { name, token }, actor, { proof, ipAddress }) {
  const of = TelegramBot.oneMore(organizationId);
  await TelegramBot.set(token, organizationId, actor, { proof, name, ipAddress }, of);
  return one(organizationId, actor.id, of.id);
}

/** The bot that the caller made in Telegram takes its place. */
async function takeMade(organizationId, actor, ipAddress) {
  const of = TelegramBot.oneMore(organizationId);
  await TelegramBot.takeMade(organizationId, actor, ipAddress, false, of);
  return one(organizationId, actor.id, of.id);
}

/** Forgets the bot, its chats and what waits for them, and ends its keys (migration 162). Answers the names of those keys. */
async function remove(organizationId, id, actor, { proof, ipAddress }) {
  await throughHome(organizationId, id);
  const prepared = await MfaSessionService.prepareFreshProof(actor.id);
  const { keys, audit } = await EnrollmentService.transaction(async (client) => {
    await TelegramBot.mustRunIt(client, actor);
    await TelegramBot.spendProof(client, actor, prepared, proof);
    // Nobody makes a key for it from here on.
    await client.query('SELECT 1 FROM bots WHERE id = $1 FOR UPDATE', [id]);
    const { rows: ending } = await client.query(
      `SELECT k.name FROM connect_keys k WHERE k.tell_bot_id = $1 AND ${WORKS} ORDER BY LOWER(k.name)`,
      [id]
    );
    const { rows } = await client.query(
      'DELETE FROM bots WHERE id = $1 AND organization_id = $2 RETURNING username, name',
      [id, organizationId]
    );
    if (!rows[0]) throw noBot();
    const names = ending.map((key) => key.name);
    return {
      keys: names,
      audit: await recordAuditEvent(client, {
        eventType: 'TELEGRAM_BOT_REMOVED',
        organizationId,
        severity: 'warning',
        actorUserId: actor.id,
        actorUsername: actor.username,
        targetId: rows[0].username ?? id,
        targetType: 'bot',
        message: `Other programs no longer write to Telegram ${
          rows[0].username ? `with @${rows[0].username}, it was forgotten` : `as ${rows[0].name}`
        }${names.length > 0 ? `, and these keys ended: ${names.join(', ')}` : ''}`,
        ipAddress
      })
    };
  });
  forwardAuditEvent(audit);
  return keys;
}

const auditChat = (organizationId, actor, eventType, username, ipAddress) =>
  logAuditEvent({
    eventType,
    organizationId,
    severity: 'info',
    actorUserId: actor.id,
    actorUsername: actor.username,
    targetId: username,
    targetType: 'bot',
    message: `${actor.username} ${eventType === 'TELEGRAM_CHAT_LINKED' ? 'reads' : 'no longer reads'} what programs tell with the bot ${username.startsWith('bot-') ? username : `@${username}`}`,
    ipAddress
  });

/** Begins to link the caller's own chat. */
async function startLink(organizationId, id, userId, how) {
  const of = await placeOf(organizationId, id);
  if (!(await runs(getPgPool(), userId, organizationId))) {
    throw refuse(403, 'not_a_member', 'only who runs the organisation is told');
  }
  return TelegramBot.startLink(userId, organizationId, how, of);
}

/** Held until the end: who loses the role at this moment either loses the chat too or does not get it. */
async function mustRun(client, organizationId, userId) {
  await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [userId]);
  await client.query('SELECT 1 FROM memberships WHERE user_id = $1 AND organization_id = $2 FOR SHARE', [
    userId,
    organizationId
  ]);
  if (!(await runs(client, userId, organizationId))) {
    throw refuse(403, 'not_a_member', 'only who runs the organisation is told');
  }
}

/** Whoever came with the code is the caller: their chat, one for each person and bot. It gets a trial at once. */
async function linkChat(organizationId, id, actor, ipAddress) {
  const of = await placeOf(organizationId, id);
  const { language, botId, chat } = await TelegramBot.takeLink(actor.id, of);
  const sealed = await CryptoShreddingService.sealForOrg(organizationId, String(chat));
  const username = await EnrollmentService.transaction(async (client) => {
    await mustRun(client, organizationId, actor.id);
    const { rows } = await client.query('SELECT username FROM bots WHERE id = $1 AND bot_id = $2 FOR SHARE', [
      id,
      botId
    ]);
    if (!rows[0]) throw refuse(409, 'no_telegram_link', 'another bot is in this place now');
    await client.query(
      `INSERT INTO bot_chats (bot, user_id, chat, language) VALUES ($1, $2, $3, $4)
       ON CONFLICT (bot, user_id) DO UPDATE SET chat = $3, language = $4, failed_at = NULL, created_at = NOW()`,
      [id, actor.id, sealed, language]
    );
    return rows[0].username;
  });
  await auditChat(organizationId, actor, 'TELEGRAM_CHAT_LINKED', username, ipAddress);
  return tryIt(organizationId, id, actor.id);
}

async function dropChat(organizationId, id, actor, ipAddress) {
  const { rows } = await getPgPool().query(
    `DELETE FROM bot_chats c USING bots b WHERE b.id = c.bot AND c.bot = $1 AND c.user_id = $2 AND b.organization_id = $3
      RETURNING COALESCE(b.username, b.id) AS bot`,
    [id, actor.id, organizationId]
  );
  if (!rows[0]) throw refuse(404, 'no_telegram_chat', 'no chat is linked');
  await auditChat(organizationId, actor, 'TELEGRAM_CHAT_UNLINKED', rows[0].bot, ipAddress);
}

/** A trial to the caller's own chat: 'sent', 'failed', or 'gone' when that chat no longer wants any. */
async function tryIt(organizationId, id, userId) {
  const { rows } = await getPgPool().query(
    `SELECT c.chat, c.language, b.name, b.token IS NULL AS home FROM bot_chats c JOIN bots b ON b.id = c.bot
      WHERE c.bot = $1 AND c.user_id = $2 AND b.organization_id = $3 AND runs_organisation(c.user_id, b.organization_id)`,
    [id, userId, organizationId]
  );
  if (!rows[0]) throw refuse(404, 'no_telegram_chat', 'no chat is linked');
  const { title, body } = wordsOf({ kind: 'trial' }, rows[0].language);
  if (rows[0].home) {
    const said = await BotMessages.sayAtHome(id, userId, `${rows[0].name}\n${title}\n${body}`, {});
    await BotMessages.heard(id, userId, said === 'sent');
    return said === 'unfit' ? 'failed' : said;
  }
  const chat = Number(await CryptoShreddingService.openForOrg(organizationId, rows[0].chat));
  const outcome = await TelegramBot.say(
    TelegramBot.programs(id, organizationId),
    chat,
    `${title}\n${body}`,
    rows[0].language
  );
  if (outcome === 'gone') {
    await getPgPool().query('DELETE FROM bot_chats WHERE bot = $1 AND user_id = $2', [id, userId]);
    return outcome;
  }
  await BotMessages.heard(id, userId, outcome === 'sent');
  return outcome === 'sent' ? outcome : 'failed';
}

module.exports = {
  mustRun,
  overview,
  one,
  placeOf,
  create,
  createThroughHome,
  change,
  join,
  takeMade,
  remove,
  startLink,
  linkChat,
  dropChat,
  tryIt
};
