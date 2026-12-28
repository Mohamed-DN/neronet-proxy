/**
 * What people ask the bot of the server for (ADR 0103): a short list of things to read, and waking a computer. Each person allows it for
 * themselves, with password and code. Telegram proves an account and neither a phone nor a person, so nothing else is ever done from
 * there. What somebody writes is never in the log.
 */
const crypto = require('node:crypto');
const { getPgPool, transaction } = require('../db/index');
const { withoutLinks } = require('./BotMessages');
const ConnectAnswers = require('./ConnectAnswers');
const ConnectWake = require('./ConnectWake');
const { CryptoShreddingService } = require('./CryptoShreddingService');
const EnrollmentService = require('./EnrollmentService');
const MfaSessionService = require('./MfaSessionService');
const TelegramBot = require('./TelegramBot');
const { WORDS } = require('./commandWords');
const { PRODUCTS } = require('../utils/products');
const { forwardAuditEvent, recordAuditEvent } = require('../utils/audit');

const READS = ['status', 'devices', 'alerts'];
const MAX_DAYS = 365;
const COMMAND = /^\/(status|devices|alerts|wake|disable|help)(?:@\w+)?$/;
const PRESS = /^([yn]):([A-Za-z0-9_-]{22})$/;
const CHOICE = /^w:([\w-]{1,60})$/;
const ANSWER_SECONDS = 120;
/** Of one person: commands in a minute, and questions in ten. */
const MOST_COMMANDS = 10;
const MOST_QUESTIONS = 6;
const MOST_NAMES = 60;

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });
const hashOf = (code) => crypto.createHash('sha256').update(code).digest('hex');
const names = (list) => list.map(({ name }) => withoutLinks(name));

/** The computers of an organisation that can be woken. One in a hidden sub-network is as unknown as one that never was. */
const computers = (organizationId) => ConnectWake.computers(organizationId);

/** What the caller allowed for themselves, what can be allowed, and who else has commands: that is for who runs the platform. */
async function overview(organizationId, user) {
  const pool = getPgPool();
  const [mine, chat, others, found] = await Promise.all([
    pool.query(
      `SELECT may, expires_at, ARRAY(SELECT service_id FROM bot_wakes w WHERE w.user_id = c.user_id) AS wake
         FROM bot_commands c WHERE user_id = $1 AND expires_at > NOW()`,
      [user.id]
    ),
    pool.query("SELECT 1 FROM alert_browsers WHERE user_id = $1 AND way = 'telegram'", [user.id]),
    pool.query(
      `SELECT u.username FROM bot_commands c JOIN users u ON u.id = c.user_id
        WHERE c.expires_at > NOW() AND c.user_id <> $1 ORDER BY LOWER(u.username)`,
      [user.id]
    ),
    computers(organizationId)
  ]);
  return {
    linked: chat.rowCount > 0,
    mine: mine.rows[0] ?? null,
    computers: found.map(({ id, name }) => ({ id, name })),
    ...(user.role === 'super-admin' && { others: others.rows.map((one) => one.username) })
  };
}

/** What stands behind "/" in this chat. Only for comfort, so nobody waits for it and nothing depends on it. */
function menu(chat, language, may) {
  const scope = { type: 'chat', chat_id: chat };
  const words = WORDS[language].menu;
  const commands = may.map((command) => ({ command, description: words[command] }));
  return TelegramBot.ask(may.length > 0 ? 'setMyCommands' : 'deleteMyCommands', {
    scope,
    ...(may.length > 0 && { commands })
  }).catch(() => {});
}

const listOf = ({ may, wake }) => [...may, ...(wake.length > 0 ? ['wake'] : []), 'disable', 'help'];

/** The caller allows this for themselves, in place of what was there. The own password was checked before. */
async function allow(organizationId, { may, wake, days }, actor, { proof, ipAddress }) {
  const known = new Map((await computers(organizationId)).map(({ id, name }) => [id, name]));
  if (wake.some((id) => !known.has(id))) throw refuse(400, 'no_such_computer', 'no such computer');
  // Whatever was written before this moment was not allowed yet.
  const trouble = await TelegramBot.listen(TelegramBot.SERVER);
  if (trouble) throw refuse(502, trouble, 'the bot cannot be read');
  const prepared = await MfaSessionService.prepareFreshProof(actor.id);
  const { audit, language } = await EnrollmentService.transaction(async (client) => {
    await require('./Bots').mustRun(client, organizationId, actor.id);
    // A new link of the chat waits until this is done, and ends it then.
    const { rows } = await client.query(
      "SELECT id, organization_id, language FROM alert_browsers WHERE user_id = $1 AND way = 'telegram' FOR UPDATE",
      [actor.id]
    );
    if (!rows[0]) throw refuse(409, 'telegram_link_first', 'your own Telegram is not linked yet');
    await TelegramBot.spendProof(client, actor, prepared, proof);
    await client.query('DELETE FROM bot_commands WHERE user_id = $1', [actor.id]);
    await client.query(
      `INSERT INTO bot_commands (user_id, organization_id, chat, may, expires_at)
       VALUES ($1, $2, $3, $4, NOW() + make_interval(days => $5))`,
      [actor.id, organizationId, rows[0].id, may, days]
    );
    await client.query('INSERT INTO bot_wakes (user_id, service_id) SELECT $1, UNNEST($2::text[])', [actor.id, wake]);
    const what = [...may.map((one) => `/${one}`), ...wake.map((id) => `/wake ${known.get(id)}`)].join(', ');
    return {
      language: rows[0].language,
      audit: await recordAuditEvent(client, {
        eventType: 'TELEGRAM_COMMANDS_ALLOWED',
        organizationId,
        severity: 'warning',
        actorUserId: actor.id,
        actorUsername: actor.username,
        targetId: actor.id,
        targetType: 'user',
        message: `${actor.username} can use these commands in Telegram for ${days} days: ${what}`,
        ipAddress
      })
    };
  });
  forwardAuditEvent(audit);
  menu(await TelegramBot.numberOf(actor.id), language, listOf({ may, wake }));
}

/**
 * Ends the commands of one person, or of everybody, and says whose. Free for everybody who has some, because it only takes away. The
 * people it was not done by are told in their chats.
 */
async function end(actor, { everybody = false, where = PRODUCTS.NeroNet, ipAddress } = {}) {
  const { ended, audits } = await transaction(async (client) => {
    const { rows } = await client.query(
      `DELETE FROM bot_commands c USING users u, alert_browsers a
        WHERE u.id = c.user_id AND a.id = c.chat AND ($1::text IS NULL OR c.user_id = $1)
        RETURNING c.user_id, c.organization_id, u.username, a.language`,
      [everybody ? null : actor.id]
    );
    const written = [];
    for (const organizationId of new Set(rows.map((one) => one.organization_id))) {
      const whose = rows.filter((one) => one.organization_id === organizationId).map((one) => one.username);
      written.push(
        await recordAuditEvent(client, {
          eventType: 'TELEGRAM_COMMANDS_ENDED',
          organizationId,
          severity: 'warning',
          actorUserId: actor?.id ?? null,
          actorUsername: actor?.username ?? 'system',
          targetId: organizationId,
          targetType: 'bot',
          message: `Commands in Telegram ended by ${actor ? `${actor.username} in ${where}` : 'this server, another program reads the bot'}, of: ${whose.join(', ')}`,
          ipAddress
        })
      );
    }
    return { ended: rows, audits: written };
  });
  audits.forEach(forwardAuditEvent);
  for (const { user_id: userId, language } of ended) {
    const chat = await TelegramBot.numberOf(userId).catch(() => null);
    if (!chat) continue;
    menu(chat, language, []);
    if (userId === actor?.id) continue;
    const words = WORDS[language];
    await TelegramBot.say(
      TelegramBot.SERVER,
      chat,
      actor ? words.endedBy(actor.username) : words.endedByConflict,
      language
    ).catch(() => {});
  }
  return ended.length;
}

/** Who writes, by the chat they linked: their commands are in `allowed`, null without any. */
async function whoIs(bot, chat) {
  const { rows } = await getPgPool().query(
    `SELECT a.user_id AS id, u.username, a.language, a.organization_id AS chat_organization, a.subscription, c.organization_id,
            c.may, c.expires_at, c.last_used_on IS DISTINCT FROM CURRENT_DATE AS first_today,
            ARRAY(SELECT service_id FROM bot_wakes w WHERE w.user_id = c.user_id) AS wake
       FROM alert_browsers a JOIN users u ON u.id = a.user_id AND u.status = 'active'
            LEFT JOIN bot_commands c ON c.chat = a.id AND c.user_id = a.user_id AND c.expires_at > NOW()
                  AND runs_organisation(c.user_id, c.organization_id)
      WHERE a.endpoint_hash = $1 AND a.way = 'telegram'`,
    [hashOf(`telegram:${bot.bot_id}:${chat}`)]
  );
  return rows[0] ?? null;
}

/** The chats that are linked, so that what a stranger writes costs nothing: looked at again after a while. */
let linked = { until: 0, places: new Set() };
async function isLinked(bot, chat) {
  if (linked.until < performance.now()) {
    const { rows } = await getPgPool().query("SELECT endpoint_hash FROM alert_browsers WHERE way = 'telegram'");
    linked = { until: performance.now() + 5_000, places: new Set(rows.map((one) => one.endpoint_hash)) };
  }
  return linked.places.has(hashOf(`telegram:${bot.bot_id}:${chat}`));
}

/** When each person wrote in the last minute. In memory: there is one reader. */
const wrote = new Map();
function tooFast(userId) {
  const since = performance.now() - 60_000;
  const recent = (wrote.get(userId) ?? []).filter((at) => at > since);
  recent.push(performance.now());
  wrote.set(userId, recent.slice(-MOST_COMMANDS - 2));
  return recent.length > MOST_COMMANDS;
}
/** Who was told already that what they wrote is too old. */
let toldLate = new Map();

const few = (list, words) =>
  list.length > MOST_NAMES ? [...list.slice(0, MOST_NAMES), words.more(list.length - MOST_NAMES)] : list;

const ANSWERS = {
  async status(who, words) {
    const [devices, alerts, services] = await Promise.all([
      ConnectAnswers.devices(who.organization_id),
      ConnectAnswers.alerts(who.organization_id),
      who.wake.length > 0 ? ConnectAnswers.services(who.organization_id) : []
    ]);
    return [
      words.connected(devices.filter((one) => one.connected).length, devices.length),
      words.open(alerts.length),
      ...services
        .filter((one) => who.wake.includes(one.id))
        .map((one) => `${withoutLinks(one.name)}: ${words.answers[one.answers]}`)
    ].join('\n');
  },
  async devices(who, words) {
    const all = await ConnectAnswers.devices(who.organization_id);
    if (all.length === 0) return words.noDevices;
    const group = (title, connected) => {
      const some = names(all.filter((one) => one.connected === connected));
      return some.length > 0 ? [`${title}\n${few(some, words).join('\n')}`] : [];
    };
    return [...group(words.on, true), ...group(words.off, false)].join('\n\n');
  },
  async alerts(who, words) {
    const all = await ConnectAnswers.alerts(who.organization_id);
    if (all.length === 0) return words.noAlerts;
    const { time_zone: timeZone } = JSON.parse(
      await CryptoShreddingService.openForOrg(who.chat_organization, who.subscription)
    );
    const at = (since) =>
      new Date(since).toLocaleString(who.language, { dateStyle: 'medium', timeStyle: 'short', timeZone });
    const lines = all.map(
      ({ kind, about, since }) =>
        `${withoutLinks(about.name ?? '')}: ${words.kinds[kind]}${since ? `, ${words.since(at(since))}` : ''}`
    );
    return few(lines, words).join('\n');
  }
};

const buttons = (rows) => ({ reply_markup: { inline_keyboard: rows } });
const button = (text, data) => ({ text: [...text].slice(0, 60).join(''), callback_data: data });

/** Asks whether to wake this computer: one button, two minutes, one use. A new question ends the one before. */
async function question(who, serviceId, chat, more) {
  const words = WORDS[who.language];
  const pool = getPgPool();
  let thing;
  try {
    thing = await ConnectWake.able(serviceId, who.organization_id);
  } catch (err) {
    if (!err.code || !err.status) throw err;
    return { text: err.name_of ? words.cannotWake(withoutLinks(err.name_of)) : words.noComputer };
  }
  const name = withoutLinks(thing.name);
  const code = crypto.randomBytes(16).toString('base64url');
  const id = crypto.randomUUID();
  const asked = await transaction(async (client) => {
    await client.query('SELECT 1 FROM bot_commands WHERE user_id = $1 FOR UPDATE', [who.id]);
    await client.query("DELETE FROM bot_orders WHERE user_id = $1 AND asked_at < NOW() - INTERVAL '1 hour'", [who.id]);
    const { rows } = await client.query(
      "SELECT COUNT(*)::int AS n FROM bot_orders WHERE user_id = $1 AND asked_at > NOW() - INTERVAL '10 minutes'",
      [who.id]
    );
    if (rows[0].n >= MOST_QUESTIONS) return false;
    await client.query('UPDATE bot_orders SET expires_at = NOW() WHERE user_id = $1 AND confirmed_at IS NULL', [
      who.id
    ]);
    const { rowCount } = await client.query(
      `INSERT INTO bot_orders (id, user_id, service_id, code_hash, expires_at)
       SELECT $1, w.user_id, w.service_id, $4, NOW() + INTERVAL '${ANSWER_SECONDS} seconds'
         FROM bot_wakes w WHERE w.user_id = $2 AND w.service_id = $3`,
      [id, who.id, serviceId, hashOf(code)]
    );
    return rowCount === 1;
  });
  if (!asked) return { text: words.tooMany };
  const sent = await TelegramBot.ask('sendMessage', {
    chat_id: chat,
    text: words.wake(name),
    ...more,
    ...buttons([[button(words.cancel, `n:${code}`), button(words.yes(name), `y:${code}`)]])
  });
  if (sent.result?.message_id) {
    await pool.query('UPDATE bot_orders SET message = $2 WHERE id = $1', [id, sent.result.message_id]);
  }
  return null;
}

/** Whether the person may use this command. /help and /disable are for everybody who is linked. */
const mayUse = (who, command) =>
  ['help', 'disable'].includes(command) ||
  Boolean(who.may && (command === 'wake' ? who.wake.length > 0 : who.may.includes(command)));

/** Somebody wrote to the bot. `late` when it was not read for a while: only ending counts then. */
async function heard(bot, { chat: { id: chat }, text, message_thread_id: thread, ...message }, { late = false } = {}) {
  const [, command] = COMMAND.exec(text ?? '') ?? [];
  if (!command || message.forward_origin || message.via_bot || message.sender_chat) return;
  if (!(await isLinked(bot, chat))) return;
  const who = await whoIs(bot, chat);
  if (!who) return;
  const words = WORDS[who.language];
  const more = { ...(thread && { message_thread_id: thread }), link_preview_options: { is_disabled: true } };
  const say = (said, how) => TelegramBot.say(TelegramBot.SERVER, chat, said, who.language, { ...more, ...how });

  // Never too late, and never too often.
  if (command === 'disable') {
    const ended = await end(who, { everybody: true, where: 'Telegram' });
    return say(ended > 0 ? words.disabled : words.nothingOn);
  }
  if (late) {
    const before = toldLate.get(who.id) ?? -Infinity;
    if (performance.now() - before < 60_000) return;
    toldLate = new Map([...toldLate].filter(([, at]) => performance.now() - at < 60_000)).set(
      who.id,
      performance.now()
    );
    return say(words.late);
  }
  if (tooFast(who.id)) return;
  if (command === 'help') {
    if (!who.may) return say(words.nothingOn);
    const until = new Date(who.expires_at).toLocaleDateString(who.language, { dateStyle: 'long' });
    return say([words.until(until), ...listOf(who).map((one) => `/${one} – ${words.menu[one]}`)].join('\n'));
  }
  if (!mayUse(who, command)) return say(words.notAllowed);
  if (who.first_today) {
    await getPgPool().query('UPDATE bot_commands SET last_used_on = CURRENT_DATE WHERE user_id = $1', [who.id]);
  }
  if (command !== 'wake') return say(await ANSWERS[command](who, words));

  const mine = (await computers(who.organization_id)).filter(({ id }) => who.wake.includes(id));
  if (mine.length === 0) return say(words.noComputer);
  if (mine.length > 1) {
    return say(words.which, buttons(mine.map(({ id, name }) => [button(withoutLinks(name), `w:${id}`)])));
  }
  const told = await question(who, mine[0].id, chat, more);
  if (told) await say(told.text);
}

/** Spends the code of a button, writes it down and leaves it for the device beside the computer. All of it or nothing. */
async function confirm(bot, chat, message, code) {
  const { audit, name } = await transaction(async (client) => {
    const { rows } = await client.query(
      `UPDATE bot_orders o SET confirmed_at = NOW() FROM bot_commands c, alert_browsers a, users u
        WHERE o.code_hash = $1 AND o.message = $2 AND o.confirmed_at IS NULL AND o.expires_at > NOW()
          AND c.user_id = o.user_id AND c.expires_at > NOW() AND runs_organisation(c.user_id, c.organization_id)
          AND a.id = c.chat AND a.user_id = c.user_id AND a.endpoint_hash = $3 AND u.id = c.user_id
        RETURNING o.id, o.service_id, c.user_id, c.organization_id, u.username`,
      [hashOf(code), message, hashOf(`telegram:${bot.bot_id}:${chat}`)]
    );
    if (!rows[0]) throw refuse(409, 'expired', 'this question is over');
    const { service_id: serviceId, user_id: userId, organization_id: organizationId, username } = rows[0];
    const thing = await ConnectWake.able(serviceId, organizationId);
    return {
      name: thing.name,
      audit: await recordAuditEvent(client, {
        eventType: 'TELEGRAM_WAKE',
        organizationId,
        severity: 'info',
        actorUserId: userId,
        actorUsername: username,
        targetId: serviceId,
        targetType: 'service',
        message: `${thing.name} woken by ${username} in Telegram`
      })
    };
  });
  forwardAuditEvent(audit);
  return name;
}

/** Somebody pressed a button. A press by anybody else, or in another chat, changes nothing. */
async function pressed(bot, { id, from, data, message }) {
  const chat = message?.chat?.id;
  if (message?.chat?.type !== 'private' || chat !== from?.id || from.is_bot || typeof data !== 'string') return;
  if (!(await isLinked(bot, chat))) return;
  const who = await whoIs(bot, chat);
  if (!who) return;
  const words = WORDS[who.language];
  // Without an answer the button goes on turning. What it says comes from the message.
  await TelegramBot.ask('answerCallbackQuery', { callback_query_id: id });
  if (tooFast(who.id)) return;
  const write = (text) => TelegramBot.ask('editMessageText', { chat_id: chat, message_id: message.message_id, text });

  const [, serviceId] = CHOICE.exec(data) ?? [];
  if (serviceId) {
    if (!who.wake?.includes(serviceId)) return write(words.notAllowed);
    const told = await question(who, serviceId, chat, {
      ...(message.message_thread_id && { message_thread_id: message.message_thread_id })
    });
    if (told) await write(told.text);
    return;
  }
  const [, answer, code] = PRESS.exec(data) ?? [];
  if (!code) return;
  if (answer === 'n') {
    const { rowCount } = await getPgPool().query(
      `UPDATE bot_orders SET expires_at = NOW()
        WHERE code_hash = $1 AND user_id = $2 AND message = $3 AND confirmed_at IS NULL`,
      [hashOf(code), who.id, message.message_id]
    );
    return write(rowCount === 1 ? words.cancelled : words.expired);
  }
  try {
    await write(words.asked(withoutLinks(await confirm(bot, chat, message.message_id, code))));
  } catch (err) {
    if (!err.code || !err.status) throw err;
    await write(err.name_of ? words.cannotWake(withoutLinks(err.name_of)) : words.expired);
  }
}

module.exports = {
  READS,
  MAX_DAYS,
  overview,
  allow,
  end,
  heard,
  pressed,
  /** For tests. */
  forget: () => {
    linked = { until: 0, places: new Set() };
    wrote.clear();
    toldLate = new Map();
  }
};
