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

/** The first line is ours and names the key, which somebody chose who runs the organisation. */
const compose = (name, { title, text }) =>
  [name, ...[...(title ? [title] : []), ...text.split('\n')].map((line) => (MARK + line).trimEnd())].join('\n');

/**
 * Keeps a message for whoever is linked now. Answers nothing about who that is, also when it is nobody. The key is asked for again in
 * the transaction.
 */
async function take(key, said) {
  const body = await CryptoShreddingService.sealForOrg(key.organization_id, compose(key.name, said));
  await transaction(async (client) => {
    // One at a time, so that the count is right.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('bot-queue'))");
    const { rows } = await client.query(
      `SELECT b.id, (SELECT COUNT(DISTINCT message) FROM bot_queue WHERE bot = b.id)::int AS waiting,
              (SELECT COUNT(DISTINCT message) FROM bot_queue)::int AS in_all
         FROM connect_keys k JOIN bots b ON b.id = k.tell_bot_id AND b.organization_id = k.organization_id AND b.kind = 'programs'
        WHERE k.id = $1 AND 'tell' = ANY(k.can) AND ${WORKS} AND runs_organisation(k.created_by, k.organization_id)`,
      [key.id]
    );
    if (!rows[0]) throw refuse(401, 'key_refused', 'this key does not work');
    if (rows[0].waiting >= MOST_WAITING || rows[0].in_all >= MOST_WAITING_IN_ALL) {
      throw refuse(429, 'too_many_waiting', 'too many messages wait to be sent', { retryAfter: 60 });
    }
    await client.query(
      `INSERT INTO bot_queue (message, bot, user_id, body)
       SELECT $1, c.bot, c.user_id, $2 FROM bot_chats c WHERE c.bot = $3`,
      [crypto.randomUUID(), body, rows[0].id]
    );
  });
}

/**
 * The oldest message of each chat whose time has come. Its next time is moved on before it is sent: another server passes over it,
 * and after a stop in between it is sent then. A later one of the same chat waits, or "down" would be read after "up". A time
 * further ahead than any pause is from a clock that was wrong.
 */
const CLAIM = `
  WITH due AS (
    SELECT q.id FROM bot_queue q
     WHERE q.next_at NOT BETWEEN NOW() AND NOW() + INTERVAL '1 hour'
       AND NOT EXISTS (SELECT 1 FROM bot_queue o WHERE o.bot = q.bot AND o.user_id = q.user_id AND o.id < q.id)
     ORDER BY q.next_at LIMIT ${AT_ONCE} FOR UPDATE SKIP LOCKED)
  UPDATE bot_queue q SET next_at = NOW() + ${PAUSE}, tries = tries + 1 FROM due WHERE q.id = due.id
  RETURNING q.id, q.bot, q.user_id, q.body`;

/** One message to one chat, if its person still runs the organisation. */
async function send({ id, bot, user_id: userId, body: sealed }) {
  const pool = getPgPool();
  const { rows } = await pool.query(
    `SELECT b.organization_id, c.chat, c.language, runs_organisation(c.user_id, b.organization_id) AS runs
       FROM bot_chats c JOIN bots b ON b.id = c.bot WHERE c.bot = $1 AND c.user_id = $2`,
    [bot, userId]
  );
  if (!rows[0]) return;
  const { organization_id: organizationId, chat, language, runs } = rows[0];
  const forget = () => pool.query('DELETE FROM bot_chats WHERE bot = $1 AND user_id = $2', [bot, userId]);
  if (!runs) return void (await forget());
  const body = await CryptoShreddingService.openForOrg(organizationId, sealed);
  const start = body.indexOf('\n') + 1;
  const outcome = await TelegramBot.say(
    TelegramBot.programs(bot, organizationId),
    Number(await CryptoShreddingService.openForOrg(organizationId, chat)),
    body,
    language,
    {
      link_preview_options: { is_disabled: true },
      // Ours, not from the text: inside it Telegram makes no address, name or command that can be tapped.
      entities: [{ type: 'code', offset: start, length: body.length - start }]
    }
  );
  if (outcome === 'gone') return void (await forget());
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

module.exports = { read, take, heard, sweep, startSweeper };
