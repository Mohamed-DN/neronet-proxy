/**
 * Bots of somebody's own that write to the bot of the server (ADR 0103): their messages reach people like those of a program with a
 * key. No token of theirs is asked for. Who one is counts by its number at Telegram, proved once with a code. What a bot says is never a
 * command, and nothing ever answers a bot, so two of them cannot keep each other busy.
 */
const crypto = require('node:crypto');
const { getPgPool, transaction } = require('../db/index');
const BotMessages = require('./BotMessages');
const EnrollmentService = require('./EnrollmentService');
const MfaSessionService = require('./MfaSessionService');
const TelegramBot = require('./TelegramBot');
const logger = require('../utils/logger');
const { forwardAuditEvent, recordAuditEvent } = require('../utils/audit');

const USERNAME = /^@?(\w{5,64})$/;
/** Anywhere in a message: many programs write words of their own around what one can set. */
const CODE = /nnb_[A-Za-z0-9_-]{22}/;
const MINUTES = 10;
/** Of one bot in an hour, and of all that write here: as for programs with a key. */
const MOST = 30;
const MOST_IN_ALL = 120;

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });
const hashOf = (code) => crypto.createHash('sha256').update(code).digest('hex');
const noBot = () => refuse(404, 'no_telegram_bot', 'there is no bot');

const audit = (client, organizationId, actor, { id, name, message, eventType }, ipAddress) =>
  recordAuditEvent(client, {
    eventType,
    organizationId,
    severity: 'warning',
    actorUserId: actor.id,
    actorUsername: actor.username,
    targetId: id,
    targetType: 'bot',
    message: message(name),
    ipAddress
  });

/** Held until the end. Only for programs that write through the bot of the server. */
async function mine(client, organizationId, id) {
  const { rows } = await client.query(
    'SELECT name, token IS NULL AS home, sender_name FROM bots WHERE id = $1 AND organization_id = $2 FOR UPDATE',
    [id, organizationId]
  );
  if (!rows[0]) throw noBot();
  if (!rows[0].home) throw refuse(409, 'own_bot', 'this bot has a chat of its own');
  return rows[0];
}

/** Begins to connect the bot called so: the code that it has to send to the bot of the server. */
async function start(organizationId, id, username, actor, { proof }) {
  const [, name] = USERNAME.exec(username ?? '') ?? [];
  if (!name || !/bot$/i.test(name)) throw refuse(400, 'invalid_bot_name', 'this is not the name of a bot');
  const home = await TelegramBot.view();
  if (!home) throw noBot();
  if (name.toLowerCase() === home.username.toLowerCase()) {
    throw refuse(409, 'telegram_same_bot', 'this bot is in use here already');
  }
  const prepared = await MfaSessionService.prepareFreshProof(actor.id);
  const code = `nnb_${crypto.randomBytes(16).toString('base64url')}`;
  await EnrollmentService.transaction(async (client) => {
    await TelegramBot.mustRunIt(client, actor);
    await mine(client, organizationId, id);
    await TelegramBot.spendProof(client, actor, prepared, proof);
    await client.query('DELETE FROM bot_senders_waiting WHERE bot = $1 OR expires_at < NOW()', [id]);
    await client.query(
      `INSERT INTO bot_senders_waiting (bot, user_id, username, code_hash, expires_at)
       VALUES ($1, $2, $3, $4, NOW() + INTERVAL '${MINUTES} minutes')`,
      [id, actor.id, name, hashOf(code)]
    );
  });
  return { code, to: home.username };
}

/** How far it is: { state: 'none' | 'waiting' | 'came', username, number, trouble }, for the one who began. */
async function state(id, userId) {
  const look = async () =>
    (
      await getPgPool().query(
        'SELECT username, came FROM bot_senders_waiting WHERE bot = $1 AND user_id = $2 AND expires_at > NOW()',
        [id, userId]
      )
    ).rows[0];
  let found = await look();
  let trouble = null;
  if (found && !found.came) {
    trouble = await TelegramBot.listen(TelegramBot.SERVER);
    found = await look();
  }
  if (!found) return { state: 'none' };
  if (!found.came) return { state: 'waiting', ...(trouble && { trouble }) };
  return { state: 'came', username: found.username, number: String(found.came) };
}

/** The caller says that this is the one. From here on only its number counts. */
async function confirm(organizationId, id, actor, ipAddress) {
  const written = await EnrollmentService.transaction(async (client) => {
    await TelegramBot.mustRunIt(client, actor);
    await client.query('LOCK TABLE telegram_bot, watch_bot, bots IN SHARE ROW EXCLUSIVE MODE');
    const { name } = await mine(client, organizationId, id);
    const { rows } = await client.query(
      `DELETE FROM bot_senders_waiting WHERE bot = $1 AND user_id = $2 AND expires_at > NOW() AND came IS NOT NULL
        RETURNING came, username`,
      [id, actor.id]
    );
    if (!rows[0]) throw refuse(409, 'telegram_making_over', 'no bot came with the code, or it is too late');
    const { came, username } = rows[0];
    const { rowCount } = await client.query(
      `SELECT 1 FROM telegram_bot WHERE bot_id = $1 UNION ALL SELECT 1 FROM watch_bot WHERE bot_id = $1
        UNION ALL SELECT 1 FROM bots WHERE bot_id = $1 OR (sender_id = $1 AND id <> $2)`,
      [came, id]
    );
    if (rowCount > 0) throw refuse(409, 'telegram_same_bot', 'this bot is in use here already');
    await client.query('UPDATE bots SET sender_id = $2, sender_name = $3 WHERE id = $1', [id, came, username]);
    return audit(
      client,
      organizationId,
      actor,
      {
        id,
        name,
        eventType: 'TELEGRAM_SENDER_CONNECTED',
        message: (as) => `The bot @${username} (${came}) can write to Telegram through the bot of the server, as ${as}`
      },
      ipAddress
    );
  });
  forwardAuditEvent(written);
}

/** What this bot writes is passed over from now on, and a connection that was begun is over. */
async function drop(organizationId, id, actor, ipAddress) {
  const written = await EnrollmentService.transaction(async (client) => {
    await TelegramBot.mustRunIt(client, actor);
    const { name, sender_name: username } = await mine(client, organizationId, id);
    await client.query('DELETE FROM bot_senders_waiting WHERE bot = $1', [id]);
    if (!username) return null;
    await client.query('UPDATE bots SET sender_id = NULL, sender_name = NULL WHERE id = $1', [id]);
    return audit(
      client,
      organizationId,
      actor,
      {
        id,
        name,
        eventType: 'TELEGRAM_SENDER_REMOVED',
        message: (as) => `The bot @${username} no longer writes to Telegram as ${as}`
      },
      ipAddress
    );
  });
  if (written) forwardAuditEvent(written);
}

/** The numbers that count, so that what an unknown bot writes costs nothing: looked at again after a while. */
let known = { until: 0, numbers: new Set() };
async function isKnown(number) {
  if (known.until < performance.now()) {
    const { rows } = await getPgPool().query('SELECT sender_id FROM bots WHERE sender_id IS NOT NULL');
    known = { until: performance.now() + 5_000, numbers: new Set(rows.map((one) => Number(one.sender_id))) };
  }
  return known.numbers.has(number);
}

/** A bot sent something, straight to this one and as its own words. */
async function heard({ from, text, message_id: number, ...message }) {
  if (typeof text !== 'string' || message.forward_origin || message.via_bot || message.sender_chat) return;
  const [code] = CODE.exec(text) ?? [];
  if (code) {
    // The first one with this name that comes with it. The code itself is passed on to nobody.
    await getPgPool().query(
      `UPDATE bot_senders_waiting SET came = $1
        WHERE code_hash = $2 AND LOWER(username) = LOWER($3::text) AND came IS NULL AND expires_at > NOW()`,
      [from.id, hashOf(code), from.username ?? '']
    );
    return;
  }
  if (!(await isKnown(from.id))) return;
  const said = BotMessages.cut(text);
  if (!said) return;
  await transaction(async (client) => {
    const { rows } = await client.query('SELECT id FROM bots WHERE sender_id = $1 FOR SHARE', [from.id]);
    if (!rows[0]) return;
    await BotMessages.inTurn(client);
    await client.query(
      "DELETE FROM bot_heard WHERE at NOT BETWEEN NOW() - INTERVAL '2 days' AND NOW() + INTERVAL '1 hour'"
    );
    const { rowCount } = await client.query(
      'INSERT INTO bot_heard (sender_id, message) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [from.id, number]
    );
    if (rowCount === 0) return;
    const { rows: count } = await client.query(
      `SELECT COUNT(*) FILTER (WHERE sender_id = $1)::int AS own, COUNT(*)::int AS in_all FROM bot_heard
        WHERE at > NOW() - INTERVAL '1 hour'`,
      [from.id]
    );
    if (count[0].own > MOST || count[0].in_all > MOST_IN_ALL) {
      if (count[0].own === MOST + 1)
        logger.warn(`[BOTS] ${rows[0].id} writes too much, the rest of the hour is passed over`);
      return;
    }
    await BotMessages.keep(client, rows[0].id, { title: '', text: said });
  });
}

module.exports = {
  start,
  state,
  confirm,
  drop,
  heard,
  /** For tests. */
  forget: () => {
    known = { until: 0, numbers: new Set() };
  }
};
