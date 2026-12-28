/**
 * The Bot API of Telegram, as much of it as alerts need (ADR 0086). The token stands in the ADDRESS of every request: no error of a
 * request may be passed on or logged as it is.
 */
const { wordsOf } = require('./alertWords');
const { shown } = require('../utils/products');

const HOST = 'https://api.telegram.org';
const TOKEN = /^(\d{5,19}):[A-Za-z0-9_-]{30,64}$/;
const TIMEOUT_MS = 8_000;
/** What was written to the bot, read a few at a time, so that the longest messages there can be still fit in one answer. */
const AT_ONCE = 20;
const MOST_BYTES = 2 * 1024 * 1024;
/** Below every message, because one that asks for a password there would not be from this server. */
const FOOT = {
  en: shown('NeroNet never asks for passwords in this chat.'),
  it: shown('NeroNet non chiede mai password in questa chat.')
};

/** Telegram asked for a pause: until when, for each chat of a bot. One chat with too many texts holds up nobody else. */
const pauses = new Map();

async function read(res) {
  const parts = [];
  let size = 0;
  for await (const part of res.body) {
    size += part.length;
    if (size > MOST_BYTES) throw new Error('too long');
    parts.push(part);
  }
  return JSON.parse(Buffer.concat(parts).toString());
}

/**
 * Asks for one thing: { result }, or { refused } with the number Telegram gives, 0 when there was no answer of its own. `waits` is for
 * how many seconds Telegram may hold the answer back.
 */
async function call(token, method, body = {}, fetch = globalThis.fetch, waits = 0) {
  if (!TOKEN.test(token)) return { refused: 401 };
  try {
    const res = await fetch(`${HOST}/bot${token}/${method}`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS + waits * 1000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const answer = await read(res);
    if (answer?.ok === true) return { result: answer.result };
    // It says "not found" of a token that is none.
    const refused = answer?.error_code === 404 ? 401 : Number(answer?.error_code) || 0;
    return { refused, why: String(answer?.description ?? ''), pause: Number(answer?.parameters?.retry_after) || 0 };
  } catch {
    return { refused: 0 };
  }
}

/**
 * One text to one private chat: 'sent', 'gone' when the person no longer wants any, 'refused' with the token, 'unfit' when Telegram
 * will never take this text, or 'failed'. `more` is what else Telegram is told of the message.
 */
async function deliver(token, chat, text, language, fetch, more = {}) {
  const line = `${token.split(':')[0]}/${chat}`;
  if (pauses.get(line) > Date.now()) return 'failed';
  pauses.delete(line);
  const { result, refused, why, pause } = await call(
    token,
    'sendMessage',
    { chat_id: chat, text: withFoot(text, language), protect_content: true, ...more },
    fetch
  );
  if (result) return 'sent';
  if (refused === 429) pauses.set(line, Date.now() + Math.min(pause, 3600) * 1000);
  if (refused === 401) return 'refused';
  // Blocked by the person, or their account is gone.
  if (refused === 403 || (refused === 400 && /chat not found/i.test(why))) return 'gone';
  return refused === 400 ? 'unfit' : 'failed';
}

/** The same for a text of this server, which is never unfit. */
async function write(...args) {
  const outcome = await deliver(...args);
  return outcome === 'unfit' ? 'failed' : outcome;
}

/** What a chat reads for a text. */
const withFoot = (text, language) => `${text}\n\n${FOOT[language]}`;

/** One alert as a whole, for whoever writes it in place of this server. */
function textOf(alert, language) {
  const { title, body } = wordsOf(alert, language);
  return withFoot(`${title}\n${body}`, language);
}

/** One alert, in the words a browser would show. */
function tell(token, { chat, time_zone: timeZone }, alert, language, fetch) {
  const { title, body } = wordsOf(alert, language, timeZone);
  return write(token, chat, `${title}\n${body}`, language, fetch);
}

/** Whether times can be written in it. */
function isTimeZone(name) {
  try {
    return typeof name === 'string' && name.length <= 64 && Boolean(new Intl.DateTimeFormat('en', { timeZone: name }));
  } catch {
    return false;
  }
}

module.exports = { AT_ONCE, TOKEN, call, deliver, isTimeZone, tell, textOf, write };
