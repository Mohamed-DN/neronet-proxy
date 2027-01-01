/**
 * What other programs tell through a bot (ADR 0102): taken with a key, written down, and sent by a loop of its own. The alerts of this
 * server never pass here, so nothing that a program does holds them up. The text of a program is never in the log.
 */
const crypto = require('crypto');
const { getPgPool, isPostgres, transaction } = require('../db/index');
const { CryptoShreddingService } = require('./CryptoShreddingService');
const TelegramBot = require('./TelegramBot');
const { WORKS } = require('./ConnectKeys');
const logger = require('../utils/logger');

const MOST_TITLE = 150;
const MOST_TEXT = 1000;
/** Messages that may wait: of one bot, and of all together. */
const MOST_WAITING = 200;
const MOST_WAITING_IN_ALL = 1000;
const KEPT = "INTERVAL '1 day'";
/** Until it is tried again: half a minute, each time twice as long, at most a quarter of an hour. Longer than one try takes. */
const PAUSE = "LEAST(30 * 2 ^ LEAST(tries, 10), 900) * INTERVAL '1 second'";
const AT_ONCE = 10;
const LOOK_MS = 3_000;
/** Telegram wants no more than about one message in a second for a chat. */
const BETWEEN_MS = 1_000;
/** Stands before every line of a program, so that none of them can look like one of this server. */
const MARK = '│ ';

const refuse = (status, code, message, more) => Object.assign(new Error(message), { status, code, ...more });

/** Without what nobody sees, or what turns a line around: only breaks between lines stay. */
const plain = (text) =>
  text
    .replace(/\r\n|[\r\v\f\u0085\u2028\u2029]/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/(?!\n)[\p{Cc}\p{Cf}\p{Co}\p{Cs}]|(?!\ufe0f)\p{Default_Ignorable_Code_Point}/gu, '')
    // A row of spaces would push what follows to the start of a line on the screen, where no mark is.
    .replace(/[\p{Zs}\u2800]+/gu, ' ')
    // Marks piled up on one letter reach over the lines beside it.
    .replace(/(\p{M}{4})\p{M}+/gu, '$1')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

/** What a program sent: { title, text }, clean. Other programs call the text `message` or `msg`. */
function read(body) {
  const { title = null, text = body?.message ?? body?.msg } = body ?? {};
  if (typeof text !== 'string' || (title !== null && typeof title !== 'string')) {
    throw refuse(400, 'invalid_request', 'text is needed, and title may be there: both are texts');
  }
  if ([...text].length > MOST_TEXT || [...(title ?? '')].length > MOST_TITLE) {
    throw refuse(413, 'too_long', `at most ${MOST_TITLE} characters of title and ${MOST_TEXT} of text`);
  }
  const said = { title: plain(title ?? '').replace(/\n+/g, ' '), text: plain(text) };
  if (!said.text) throw refuse(400, 'invalid_request', 'text is empty');
  return said;
}

/** Names that no page on the internet has, and files: a name alone, without the beginning of an address and without a path. */
const NO_SITE =
  /^[\p{L}\p{N}_.-]+\.(?:local|localhost|lan|internal|arpa|test|invalid|log|txt|json|ya?ml|conf|cfg|ini|gz|tar|tgz|bak|iso|img|sql|db|js|php|html?|service|timer|socket|mount)(?::\d+)?$/iu;
/** An address, also one written without its beginning: this chat is the one that people trust, and a key can be stolen. */
const ADDRESS =
  /[\p{L}\p{N}+.-]+:\/\/\S*|(?:mailto|tg|tel):\S+|(?:[\p{L}\p{N}_-]+[.\u3002\uff0e\uff61])+[\p{L}][\p{L}\p{N}-]+(?::\d+)?(?:[/?#]\S*)?|\d+(?:\.\d+){3}(?::\d+)?[/?#]\S*/giu;
const withoutLinks = (text) => text.replace(ADDRESS, (found) => (NO_SITE.test(found) ? found : '[link]'));

/** The first line is ours. It names what writes and the key, both chosen by somebody who runs the organisation or the platform. */
const compose = (name, { title, text }) =>
  [name, ...[...(title ? [title] : []), ...text.split('\n')].map((line) => (MARK + line).trimEnd())].join('\n');

/** What another bot wrote (ADR 0103), clean and no longer than what a program may send. Empty when nothing is left. */
function cut(said) {
  const letters = [...plain(said)];
  return letters.length > MOST_TEXT ? `${letters.slice(0, MOST_TEXT - 1).join('')}…` : letters.join('');
}

/** One at a time until the end, so that the count is right. */
const inTurn = (client) => client.query("SELECT pg_advisory_xact_lock(hashtext('bot-queue'))");

/** Whether nothing more may wait: of this bot, or in all. */
async function isFull(client, bot) {
  const { rows } = await client.query(
    `SELECT (SELECT COUNT(DISTINCT message) FROM bot_queue WHERE bot = $1)::int AS waiting,
            (SELECT COUNT(DISTINCT message) FROM bot_queue)::int AS in_all`,
    [bot]
  );
  return rows[0].waiting >= MOST_WAITING || rows[0].in_all >= MOST_WAITING_IN_ALL;
}

const queue = (client, bot, body) =>
  client.query(
    `INSERT INTO bot_queue (message, bot, user_id, body)
     SELECT $1, c.bot, c.user_id, $2 FROM bot_chats c WHERE c.bot = $3`,
    [crypto.randomUUID(), body, bot]
  );

const cleaned = (bot, { title, text }) =>
  bot.links ? { title, text } : { title: withoutLinks(title), text: withoutLinks(text) };

/** Keeps what a bot wrote for whoever hears it. Nobody is told that it was too much: a bot gets no answer. */
async function keep(client, id, said) {
  const { rows } = await client.query('SELECT name, links, organization_id FROM bots WHERE id = $1', [id]);
  if (!rows[0] || (await isFull(client, id))) return;
  const body = compose(rows[0].name, cleaned(rows[0], said));
  await queue(client, id, await CryptoShreddingService.sealForOrg(rows[0].organization_id, body));
}

/**
 * Keeps a message for whoever is linked now. Answers nothing about who that is, also when it is nobody. The key is asked for again in
 * the transaction.
 */
async function take(key, said) {
  const bot = (
    await getPgPool().query('SELECT name, links, token IS NULL AS home FROM bots WHERE id = $1', [key.tell_bot_id])
  ).rows[0];
  if (!bot) throw refuse(401, 'key_refused', 'this key does not work');
  const name = bot.home && bot.name !== key.name ? `${bot.name} · ${key.name}` : key.name;
  const body = await CryptoShreddingService.sealForOrg(key.organization_id, compose(name, cleaned(bot, said)));
  await transaction(async (client) => {
    await inTurn(client);
    const { rows } = await client.query(
      `SELECT b.id
         FROM connect_keys k JOIN bots b ON b.id = k.tell_bot_id AND b.organization_id = k.organization_id AND b.kind = 'programs'
        WHERE k.id = $1 AND 'tell' = ANY(k.can) AND ${WORKS} AND runs_organisation(k.created_by, k.organization_id)`,
      [key.id]
    );
    if (!rows[0]) throw refuse(401, 'key_refused', 'this key does not work');
    if (await isFull(client, rows[0].id)) {
      throw refuse(429, 'too_many_waiting', 'too many messages wait to be sent', { retryAfter: 60 });
    }
    await queue(client, rows[0].id, body);
  });
}

/**
 * The oldest message of each chat whose time has come. Its next time is moved on before it is sent: another server passes over it,
 * and after a stop in between it is sent then. A later one of the same chat waits, or "down" would be read after "up". A time
 * further ahead than any pause is from a clock that was wrong. All that goes through the bot of the server is one chat for a person.
 */
const CLAIM = `
  WITH home AS (SELECT id FROM bots WHERE token IS NULL), due AS (
    SELECT q.id FROM bot_queue q
     WHERE q.next_at NOT BETWEEN NOW() AND NOW() + INTERVAL '1 hour'
       AND NOT EXISTS (SELECT 1 FROM bot_queue o
             WHERE o.user_id = q.user_id AND o.id < q.id
               AND (o.bot = q.bot OR (o.bot IN (SELECT id FROM home) AND q.bot IN (SELECT id FROM home))))
     ORDER BY q.next_at LIMIT ${AT_ONCE} FOR UPDATE SKIP LOCKED)
  UPDATE bot_queue q SET next_at = NOW() + ${PAUSE}, tries = tries + 1 FROM due WHERE q.id = due.id
  RETURNING q.id, q.bot, q.user_id, q.body`;

/**
 * One text through the bot of the server, into the chat that this person linked with it, or 'gone' without one. That the person hears
 * these programs is kept: it holds again with their next chat.
 */
async function sayAtHome(bot, userId, body, more) {
  const { rows } = await getPgPool().query(
    `SELECT a.id, a.language, b.name, CASE WHEN c.topic_in = a.id THEN c.topic END AS topic
       FROM bot_chats c JOIN bots b ON b.id = c.bot JOIN alert_browsers a ON a.user_id = c.user_id AND a.way = 'telegram'
      WHERE c.bot = $1 AND c.user_id = $2`,
    [bot, userId]
  );
  if (!rows[0]) return 'gone';
  const { id, language, name, topic } = rows[0];
  const keep = (at) =>
    getPgPool().query('UPDATE bot_chats SET topic = $3, topic_in = $4 WHERE bot = $1 AND user_id = $2', [
      bot,
      userId,
      at,
      id
    ]);
  const chat = await TelegramBot.numberOf(userId);
  return TelegramBot.sayInTopic(chat, body, language, more, { name, topic: topic && Number(topic), keep });
}

/** One message to one chat, if its person still runs the organisation. */
async function send({ id, bot, user_id: userId, body: sealed }) {
  const pool = getPgPool();
  const { rows } = await pool.query(
    `SELECT b.organization_id, b.token IS NULL AS home, c.chat, c.language, runs_organisation(c.user_id, b.organization_id) AS runs
       FROM bot_chats c JOIN bots b ON b.id = c.bot WHERE c.bot = $1 AND c.user_id = $2`,
    [bot, userId]
  );
  if (!rows[0]) return;
  const { organization_id: organizationId, home, chat, language, runs } = rows[0];
  const forget = () => pool.query('DELETE FROM bot_chats WHERE bot = $1 AND user_id = $2', [bot, userId]);
  if (!runs) return void (await forget());
  const body = await CryptoShreddingService.openForOrg(organizationId, sealed);
  const start = body.indexOf('\n') + 1;
  const more = {
    link_preview_options: { is_disabled: true },
    // Ours, not from the text: inside it Telegram makes no address, name or command that can be tapped.
    entities: [{ type: 'code', offset: start, length: body.length - start }]
  };
  const outcome = home
    ? await sayAtHome(bot, userId, body, more)
    : await TelegramBot.say(
        TelegramBot.programs(bot, organizationId),
        Number(await CryptoShreddingService.openForOrg(organizationId, chat)),
        body,
        language,
        more
      );
  if (outcome === 'gone' && !home) return void (await forget());
  if (outcome === 'unfit') logger.warn(`[BOTS] Telegram does not take message ${id} of ${bot}, it was dropped`);
  if (outcome !== 'failed') await pool.query('DELETE FROM bot_queue WHERE id = $1', [id]);
  await heard(bot, userId, outcome === 'sent');
}

/** Remembers whether the last message arrived, for the page. */
const heard = (bot, userId, arrived) =>
  getPgPool().query(
    `UPDATE bot_chats SET failed_at = CASE WHEN $3 THEN NULL ELSE NOW() END
      WHERE bot = $1 AND user_id = $2 AND (failed_at IS NOT NULL) = $3`,
    [bot, userId, arrived]
  );

/** Sends what is due, one message for each chat, and forgets what is too old. Answers how many it took on. */
async function sweep() {
  const pool = getPgPool();
  const { rowCount: old } = await pool.query(
    `DELETE FROM bot_queue WHERE taken_at NOT BETWEEN NOW() - ${KEPT} AND NOW() + ${KEPT}`
  );
  if (old > 0) logger.warn(`[BOTS] ${old} messages of other programs could not be sent within a day and were dropped`);
  const { rows } = await pool.query(CLAIM);
  await Promise.all(
    rows.map((one) =>
      send(one).catch((err) => logger.warn(`[BOTS] message ${one.id} of ${one.bot} was not sent: ${err.message}`))
    )
  );
  return rows.length;
}

let timer = null;

function startSweeper() {
  if (timer || !isPostgres()) return;
  let running = false;
  timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      while ((await sweep()) > 0) await new Promise((resolve) => setTimeout(resolve, BETWEEN_MS).unref());
    } catch (err) {
      logger.warn(`[BOTS] what programs said was not looked at: ${err.message}`);
    } finally {
      running = false;
    }
  }, LOOK_MS);
  timer.unref();
}

module.exports = { withoutLinks, cut, inTurn, keep, read, take, heard, sayAtHome, sweep, startSweeper };
