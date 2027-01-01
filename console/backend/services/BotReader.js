/**
 * Reads what is written to the bot of the server, for as long as somebody may give it commands or another bot writes to it (ADR 0103).
 * Telegram is asked, and holds its answer back until there is something: nothing of this server is opened to the Internet. One server
 * reads at a time (TelegramBot.read); the others look whether it still does.
 */
const { getPgPool, isPostgres } = require('../db/index');
const BotCommands = require('./BotCommands');
const TelegramBot = require('./TelegramBot');
const logger = require('../utils/logger');

const WAIT_SECONDS = 25;
const LOOK_MS = 5_000;
/** The row is free again a second after a read. */
const NEXT_MS = 1_100;
const MOST_PAUSE_MS = 5 * 60_000;
/** So long another program may read the bot, too, before the commands end. A read that a stop cut off is over at Telegram before. */
const CONFLICT_MS = 2 * 60_000;

const wanted = async () =>
  (
    await getPgPool().query(
      `SELECT EXISTS (SELECT 1 FROM telegram_bot)
          AND (EXISTS (SELECT 1 FROM bot_commands WHERE expires_at > NOW())
               OR EXISTS (SELECT 1 FROM bots WHERE sender_id IS NOT NULL)
               OR EXISTS (SELECT 1 FROM bot_senders_waiting WHERE expires_at > NOW())) AS yes`
    )
  ).rows[0].yes;

let troubles = 0;
let conflictSince = null;

/** One look, and one read if somebody wants it. Answers how long to wait before the next. */
async function step(waits = WAIT_SECONDS) {
  if (!(await wanted())) {
    troubles = 0;
    conflictSince = null;
    return LOOK_MS;
  }
  const { busy, trouble } = await TelegramBot.read(TelegramBot.SERVER, waits);
  if (busy) return LOOK_MS;
  if (!trouble) {
    if (troubles > 0) logger.info('[TELEGRAM] what is written to the bot is read again');
    troubles = 0;
    conflictSince = null;
    return NEXT_MS;
  }
  if (troubles === 0) logger.warn(`[TELEGRAM] what is written to the bot cannot be read: ${trouble}`);
  troubles += 1;
  if (trouble !== 'telegram_bot_in_use') conflictSince = null;
  else if (conflictSince === null) conflictSince = performance.now();
  else if (performance.now() - conflictSince > CONFLICT_MS) {
    // Whoever reads it too has the token, and sees and swallows what people write.
    conflictSince = null;
    await BotCommands.end(null, { everybody: true });
  }
  return Math.min(LOOK_MS * 2 ** Math.min(troubles - 1, 10), MOST_PAUSE_MS);
}

let timer = null;

function startSweeper() {
  if (timer || !isPostgres()) return;
  const next = (ms) => {
    timer = setTimeout(async () => {
      let pause = LOOK_MS;
      try {
        pause = await step();
      } catch (err) {
        logger.warn(`[TELEGRAM] what is written to the bot was not looked at: ${err.message}`);
      }
      next(pause);
    }, ms);
    timer.unref();
  };
  next(LOOK_MS);
}

module.exports = { step, startSweeper };
