import { DurableObject } from 'cloudflare:workers';
import { isLost, needsTime, step } from './rules.js';
import { buttonText, textOf } from './texts.js';

const REQUEST_MOST = 8 * 1024;
const UPDATE_MOST = 64 * 1024;
const ALARM_MS = 60_000;
const TELEGRAM_MS = 10_000;
const PREFIX = 'nero-survival-v1\n';
const STATE = 1;
const KEY = 2;

const encoder = new TextEncoder();
const json = (body, status = 200) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
const hex = (bytes) => Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
const fromHex = (text) => Uint8Array.from(text.match(/../g), (pair) => parseInt(pair, 16));
const toBase64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const fromBase64 = (text) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

/** Null when the body is longer than `most`, whatever its header says. */
async function readBody(request, most) {
  if (Number(request.headers.get('Content-Length')) > most) return null;
  const chunks = [];
  let length = 0;
  for await (const chunk of request.body ?? []) {
    length += chunk.length;
    if (length > most) return null;
    chunks.push(chunk);
  }
  return new TextDecoder().decode(await new Blob(chunks).arrayBuffer());
}

function parse(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function signedBytes(type, payload) {
  const head = encoder.encode(`${PREFIX}${type}\n`);
  const bytes = new Uint8Array(head.length + payload.length);
  bytes.set(head);
  bytes.set(payload, head.length);
  return bytes;
}

/** The payload of an envelope that `key` signed, or null. Nothing of it is read before the signature holds. */
export async function openEnvelope(envelope, type, key) {
  if (typeof envelope?.payload !== 'string' || !/^[0-9a-f]{128}$/.test(envelope.signature)) return null;
  if (!/^[0-9a-f]{64}$/.test(key ?? '')) return null;
  try {
    const payload = fromBase64(envelope.payload);
    const verifier = await crypto.subtle.importKey('raw', fromHex(key), 'Ed25519', false, ['verify']);
    const good = await crypto.subtle.verify(
      'Ed25519',
      verifier,
      fromHex(envelope.signature),
      signedBytes(type, payload)
    );
    return good ? parse(new TextDecoder().decode(payload)) : null;
  } catch {
    return null;
  }
}

async function sameText(one, other) {
  const [a, b] = await Promise.all([one, other].map((text) => crypto.subtle.digest('SHA-256', encoder.encode(text))));
  return hex(a) === hex(b);
}

export class Judge extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS kept (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
  }

  now() {
    return Math.floor(Date.now() / 1000);
  }

  read(id) {
    const [row] = this.sql.exec('SELECT value FROM kept WHERE id = ?', id);
    return row ? JSON.parse(row.value) : null;
  }

  write(id, value) {
    this.sql.exec('INSERT OR REPLACE INTO kept (id, value) VALUES (?, ?)', id, JSON.stringify(value));
  }

  /**
   * Read, decide and write without a pause between them, and never from memory: for a moment there may be two of this object, and
   * only the storage knows which one counts. The answer leaves when the write has held.
   */
  async take(event) {
    const before = this.read(STATE);
    const { state, answer, messages } = step(before, event, this.now(), () =>
      hex(crypto.getRandomValues(new Uint8Array(16)))
    );
    if (state !== before) {
      this.write(STATE, state);
      await this.ctx.storage.sync();
      if (needsTime(state)) await this.wake();
    }
    return { state, answer, messages };
  }

  async wake() {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + ALARM_MS);
  }

  async fetch(request) {
    const { pathname, origin } = new URL(request.url);
    if (pathname === '/v1/key') return json({ judge_key: (await this.key()).public, lost: isLost(this.read(STATE)) });
    if (pathname === '/v1/telegram') return this.fromTelegram(request);
    return this.fromServer(request, origin);
  }

  async fromServer(request, origin) {
    const body = await readBody(request, REQUEST_MOST);
    if (body === null) return json({ error: 'too_large' }, 413);
    const envelope = parse(body);
    if (!envelope) return json({ error: 'bad_request' }, 400);

    // Who signed it decides who is asking. What the payload says about it has only to agree.
    const standinKey = this.read(STATE)?.settings?.standin_key;
    const home = await openEnvelope(envelope, 'judge-request', this.env.HOME_KEY);
    const payload = home ?? (await openEnvelope(envelope, 'judge-request', standinKey));
    if (!payload || payload.from !== (home ? 'home' : 'standin')) return json({ error: 'bad_signature' }, 401);
    // The key may have been changed while the signature was checked.
    if (!home && this.read(STATE)?.settings?.standin_key !== standinKey) return json({ error: 'bad_signature' }, 401);

    const { answer, messages } = await this.take({
      ...payload,
      type: 'request',
      home_key: this.env.HOME_KEY,
      url: `${origin}/v1/telegram`
    });
    this.ctx.waitUntil(this.deliver(messages));
    const { grant } = answer.body;
    return json(grant ? { ...answer.body, grant: await this.sign('grant', grant) } : answer.body, answer.status);
  }

  async fromTelegram(request) {
    const given = request.headers.get('X-Telegram-Bot-Api-Secret-Token') ?? '';
    const secret = this.read(STATE)?.hook?.secret;
    if (!secret || !(await sameText(given, secret))) return json({ error: 'bad_secret' }, 401);
    const body = await readBody(request, UPDATE_MOST);
    const update = body === null ? null : parse(body);
    // Telegram sends again whatever is not answered with 200. What cannot be read now never will be.
    if (update) this.ctx.waitUntil(this.deliver((await this.take({ type: 'telegram', update })).messages));
    return json({});
  }

  async alarm() {
    // First of all, so that nothing that fails below can stop the clock.
    await this.ctx.storage.setAlarm(Date.now() + ALARM_MS);
    const { messages } = await this.take({ type: 'alarm' });
    await this.deliver(messages);
    if (!needsTime(this.read(STATE))) await this.ctx.storage.deleteAlarm();
  }

  async deliver(messages) {
    for (const message of messages) {
      const result = await this.toTelegram(message);
      if (!result) continue;
      const { messages: more } = await this.take(result);
      await this.deliver(more);
    }
  }

  /** Does one thing at Telegram, and gives the event that tells the rules how it went. */
  async toTelegram(message) {
    const { settings, hook, old_hooks: old, outbox } = this.read(STATE);
    if (message.do !== 'unhook' && !settings.bot_token) return null;
    if (message.do === 'hook') {
      if (!hook) return null;
      const asked = { url: hook.url, secret_token: hook.secret, allowed_updates: ['message', 'callback_query'] };
      const { ok } = await this.call(settings.bot_token, 'setWebhook', { ...asked, drop_pending_updates: true });
      return { type: 'hooked', secret: hook.secret, ok };
    }
    if (message.do === 'unhook') {
      const token = old.find(({ id }) => id === message.id)?.token;
      if (!token) return null;
      const { ok, gone } = await this.call(token, 'deleteWebhook', {});
      return { type: 'hooked', old: message.id, ok: ok || gone };
    }
    // The one before it may have taken seconds, and this one may not be true any more.
    if (message.id && !outbox.some(({ id, do: what }) => id === message.id && what === message.do)) return null;
    const text = textOf(settings.language, message.key, message.params, this.now());
    if (message.do === 'answer') {
      // Counts for seconds only, so it is never tried again.
      await this.call(settings.bot_token, 'answerCallbackQuery', { callback_query_id: message.callback_id, text });
      return null;
    }
    const row = message.buttons.map(({ id, act }) => ({ text: buttonText(settings.language, act), callback_data: id }));
    const edit = message.do === 'edit';
    const { ok, gone, result } = await this.call(settings.bot_token, edit ? 'editMessageText' : 'sendMessage', {
      chat_id: settings.chat,
      ...(edit ? { message_id: message.message_id } : {}),
      text,
      reply_markup: { inline_keyboard: row.map((button) => [button]) }
    });
    return {
      type: 'sent',
      do: message.do,
      id: message.id,
      revision: message.revision,
      buttons: row.length > 0,
      ok,
      gone,
      message_id: result?.message_id ?? null
    };
  }

  /** Never throws and never logs: the address holds the token. */
  async call(token, method, body) {
    try {
      const response = await fetch(`${this.env.TELEGRAM_BASE}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TELEGRAM_MS)
      });
      const answer = await response.json();
      const ok = response.ok && answer?.ok === true;
      return { ok, gone: !ok && [400, 401, 403, 404].includes(response.status), result: answer?.result };
    } catch {
      return { ok: false, gone: false };
    }
  }

  /** Made here at the first question for it. The private half never leaves this storage. */
  async key() {
    if (!this.read(KEY)) {
      const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
      const made = {
        public: hex(await crypto.subtle.exportKey('raw', pair.publicKey)),
        private: toBase64(await crypto.subtle.exportKey('pkcs8', pair.privateKey))
      };
      // Another request may have made one meanwhile.
      if (!this.read(KEY)) this.write(KEY, made);
      await this.ctx.storage.sync();
    }
    return this.read(KEY);
  }

  async sign(type, value) {
    const { private: kept } = await this.key();
    const signer = await crypto.subtle.importKey('pkcs8', fromBase64(kept), 'Ed25519', false, ['sign']);
    const payload = encoder.encode(JSON.stringify(value));
    return {
      payload: toBase64(payload),
      signature: hex(await crypto.subtle.sign('Ed25519', signer, signedBytes(type, payload)))
    };
  }
}

const ROUTES = { '/v1/request': 'POST', '/v1/telegram': 'POST', '/v1/key': 'GET' };

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (!Object.hasOwn(ROUTES, pathname)) return json({ error: 'not_found' }, 404);
    if (ROUTES[pathname] !== request.method) return json({ error: 'bad_method' }, 405);
    if (!/^[0-9a-f]{64}$/.test(env.HOME_KEY ?? '')) return json({ error: 'not_configured' }, 503);
    const most = pathname === '/v1/telegram' ? UPDATE_MOST : REQUEST_MOST;
    if (Number(request.headers.get('Content-Length')) > most) return json({ error: 'too_large' }, 413);
    try {
      return await env.JUDGE.get(env.JUDGE.idFromName('judge')).fetch(request);
    } catch {
      // Whoever asks tries again in a minute. The reason stays out of the answer.
      return json({ error: 'unavailable' }, 503);
    }
  }
};
