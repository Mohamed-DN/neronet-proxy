// Alerts on Telegram (ADR 0086): one's own bot, one's own chat, the words of a browser, and a token that shows up nowhere.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { makeAccountsLongStanding, OWN_PASSWORD, OWN_PASSWORD_HASH } = require('./helpers/longStanding');
const { settleAuditWrites } = require('../utils/audit');
const { createApp } = require('../server');
const { KINDS, wordsOf } = require('../services/alertWords');
const AlertService = require('../services/AlertService');
const Telegram = require('../services/Telegram');
const TelegramBot = require('../services/TelegramBot');
const logger = require('../utils/logger');

const ORG = 'org-tg';
const TOKEN = `7000000001:${'A'.repeat(35)}`;
const NEW_TOKEN = `7000000001:${'B'.repeat(35)}`;
const OTHER_BOT = `7000000002:${'C'.repeat(35)}`;

describe('the words of an alert', () => {
  const shown = async (alert) => {
    const on = {};
    let notice;
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../frontend/public/sw.js'), 'utf8'), {
      self: {
        addEventListener: (name, handler) => (on[name] = handler),
        registration: { showNotification: async (title, { body }) => (notice = { title, body }) }
      },
      Date
    });
    on.push({ data: { json: () => alert }, waitUntil: () => {} });
    return notice;
  };

  it('are those that the browser shows', async () => {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const [from, to, later] = ['2026-12-26T04:00:00Z', '2026-12-26T05:10:00Z', '2026-12-28T05:10:00Z'];
    assert.ok(KINDS.length > 20);
    for (const language of ['en', 'it']) {
      const all = [...KINDS, 'something-new'].map((kind) => ({ kind, count: 2, from, to }));
      all.push({ kind: 'server-off', count: 1, from, to: later, away: 0 }, { kind: 'server-off', from, to, away: 3 });
      for (const alert of all) {
        assert.deepStrictEqual(
          wordsOf(alert, language, zone),
          await shown({ ...alert, language }),
          JSON.stringify(alert)
        );
      }
    }
  });

  it('give the times where the person is', () => {
    const alert = { kind: 'server-off', from: '2026-12-25T22:30:00Z', to: '2026-12-25T23:30:00Z' };
    assert.match(wordsOf(alert, 'it', 'UTC').body, /^22:30 – 23:30\.$/);
    assert.match(wordsOf(alert, 'it', 'Europe/Rome').body, /25 dic.* 23:30 – 26 dic.* 0:30\.$/);
  });
});

describe('the Bot API', () => {
  const answer = (status, body) => async () => new Response(JSON.stringify(body), { status });
  const write = (token, fetch) => Telegram.write(token, 5, 'x', 'en', fetch);

  it('is asked at one address, without following it elsewhere, and what it sends cannot be passed on', async () => {
    let asked;
    const fetch = async (url, options) => {
      asked = { url, options, body: JSON.parse(options.body) };
      return new Response(JSON.stringify({ ok: true, result: {} }));
    };
    assert.strictEqual(await write(TOKEN, fetch), 'sent');
    assert.strictEqual(asked.url, `https://api.telegram.org/bot${TOKEN}/sendMessage`);
    assert.strictEqual(asked.options.redirect, 'error');
    assert.deepStrictEqual([asked.body.chat_id, asked.body.protect_content], [5, true]);
    assert.match(asked.body.text, /never asks for a password here\.$/);
    asked = null;
    assert.strictEqual(await write('7000000001:../../x', fetch), 'refused');
    assert.strictEqual(asked, null, 'what is no token goes nowhere');
  });

  it('tells who blocked the bot from a token that ended, and keeps a pause that it is asked for', async () => {
    const no = (code, description = '', parameters) =>
      answer(code, { ok: false, error_code: code, description, parameters });
    assert.strictEqual(await write(TOKEN, no(403, 'Forbidden: bot was blocked by the user')), 'gone');
    assert.strictEqual(await write(TOKEN, no(400, 'Bad Request: chat not found')), 'gone');
    assert.strictEqual(await write(TOKEN, no(400, 'Bad Request: other')), 'failed');
    assert.strictEqual(await write(TOKEN, no(401)), 'refused');
    assert.strictEqual(await write(TOKEN, no(404)), 'refused');
    assert.strictEqual(await write(TOKEN, async () => new Response('<html>', { status: 502 })), 'failed');
    assert.strictEqual(await write(TOKEN, async () => new Response('x'.repeat(3e6))), 'failed');
    const busy = `7000000009:${'D'.repeat(35)}`;
    assert.strictEqual(await write(busy, no(429, '', { retry_after: 30 })), 'failed');
    assert.strictEqual(
      await write(busy, answer(200, { ok: true, result: {} })),
      'failed',
      'not before the pause is over'
    );
    const other = await Telegram.write(busy, '43', 'x', 'en', answer(200, { ok: true, result: {} }));
    assert.strictEqual(other, 'sent', 'and nobody else waits for it');
  });
});

describe('alerts on Telegram', () => {
  let db;
  let pool;
  let app;
  const as = {};
  const lines = [];
  const loud = {};
  /** What stands in for Telegram: the bots it knows, what was written to them, what they wrote, and what it answers instead. */
  let bots;
  let inbox;
  let written;
  let instead;
  let updates;

  const telegram = async (url, options) => {
    const [, token, method] = /^https:\/\/api\.telegram\.org\/bot([^/]+)\/(\w+)$/.exec(url);
    const body = JSON.parse(options.body);
    const say = (result) => new Response(JSON.stringify({ ok: true, result }));
    const code = instead[method] ?? (bots[token] ? null : 401);
    if (code instanceof Error) throw Object.assign(code, { message: `${url} did not answer` });
    if (code) return new Response(JSON.stringify({ ok: false, error_code: code, description: url }), { status: code });
    if (method === 'getMe') return say({ id: Number(token.split(':')[0]), is_bot: true, username: bots[token] });
    if (method === 'getWebhookInfo') return say({ url: instead.hook ?? '' });
    if (method === 'getUpdates') {
      inbox = inbox.filter((update) => update.update_id >= body.offset);
      return say(inbox.slice(0, body.limit));
    }
    written.push([body.chat_id, body.text]);
    return say({ message_id: written.length });
  };
  const call = (who, method, where, body) =>
    request(app)[method](`/api/alerts${where}`).set('Authorization', `Bearer ${as[who]}`).send(body);
  const setBot = (token = TOKEN, who = 'owner', password = OWN_PASSWORD, more = {}) =>
    call(who, 'put', '/telegram', { token, current_password: password, ...more });
  const says = (chat, text, from = { first_name: 'Anna' }, type = 'private') =>
    inbox.push({ update_id: ++updates, message: { chat: { id: chat, type }, from: { id: chat, ...from }, text } });
  /** The other server, or this one a second ago, has finished reading. */
  const rested = () => pool.query('UPDATE telegram_bot SET reading_until = NULL');
  const link = async (who, chat, from) => {
    const { url } = (await call(who, 'post', '/telegram/link', { language: 'it', time_zone: 'Europe/Rome' })).body;
    const code = new URL(url).searchParams.get('start');
    says(chat, `/start ${code}`, from);
    await rested();
    return code;
  };
  const linked = async (who, chat) => {
    await link(who, chat);
    assert.strictEqual((await call(who, 'get', '/telegram/link')).body.state, 'came');
    const done = await call(who, 'post', '/telegram/link/confirm');
    assert.strictEqual(done.status, 200, JSON.stringify(done.body));
    return done.body;
  };

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    await pool.query(`INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'Home', 'tg')`);
    for (const [who, role] of [
      ['owner', 'super-admin'],
      ['admin', 'admin'],
      ['member', 'user']
    ]) {
      const id = `usr-tg-${who}`;
      await pool.query(
        'INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $2, $3, $4, $5, $6)',
        [id, `tg${who}`, `${who}@tg.local`, OWN_PASSWORD_HASH, role, ORG]
      );
      await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
        `mem-tg-${who}`,
        id,
        ORG,
        role === 'user' ? 'member' : 'admin'
      ]);
      as[who] = await issueConsoleTestToken({ id, username: `tg${who}`, role, organization_id: ORG });
    }
    TelegramBot.setFetch(telegram);
    for (const level of ['info', 'warn', 'error', 'debug']) {
      loud[level] = logger[level];
      logger[level] = (...said) => lines.push(said.map(String).join(' '));
    }
  });

  beforeEach(async () => {
    bots = { [TOKEN]: 'home_alerts_bot', [NEW_TOKEN]: 'home_alerts_bot', [OTHER_BOT]: 'second_bot' };
    [inbox, written, instead, updates] = [[], [], {}, 100];
    for (const table of ['telegram_bot', 'telegram_links', 'alert_browsers', 'alerts_told', 'server_disk']) {
      await pool.query(`DELETE FROM ${table}`);
    }
    await makeAccountsLongStanding(pool);
  });

  after(async () => {
    TelegramBot.setFetch(null);
    Object.assign(logger, loud);
    await settleAuditWrites();
    await db.cleanup();
  });

  it('takes a bot from whoever runs the platform, with their password, and never shows its token', async () => {
    assert.strictEqual((await call('owner', 'get', '')).body.telegram, null);
    assert.strictEqual((await setBot(TOKEN, 'admin')).status, 403);
    assert.notStrictEqual((await setBot(TOKEN, 'owner', 'wrong')).status, 200);
    for (const bad of ['', 'x', '123:short', `${TOKEN}/../x`]) {
      assert.strictEqual((await setBot(bad)).body.code, 'telegram_token_refused', bad);
    }
    const unknown = await setBot(`7000000003:${'E'.repeat(35)}`);
    assert.deepStrictEqual([unknown.status, unknown.body.code], [400, 'telegram_token_refused']);
    instead = { hook: 'https://elsewhere.example' };
    assert.strictEqual((await setBot()).body.code, 'telegram_bot_in_use');
    instead = { getMe: new Error() };
    assert.strictEqual((await setBot()).body.code, 'telegram_no_answer');
    assert.strictEqual((await pool.query('SELECT 1 FROM telegram_bot')).rowCount, 0);
    instead = {};
    const set = await setBot();
    assert.deepStrictEqual(set.body, { telegram: { username: 'home_alerts_bot', name: null, refused: false } });
    assert.deepStrictEqual((await call('admin', 'get', '')).body.telegram, set.body.telegram);
    assert.strictEqual((await call('member', 'get', '')).body.telegram, undefined);
    const { rows } = await pool.query('SELECT token FROM telegram_bot');
    assert.ok(!rows[0].token.includes('AAAAAAAA'), 'sealed');
  });

  it('links the chat that came with the code, once the person says that it is theirs', async () => {
    assert.strictEqual(
      (await call('admin', 'post', '/telegram/link', { language: 'it', time_zone: 'UTC' })).status,
      404
    );
    await setBot();
    for (const wrong of [
      { language: 'it' },
      { language: 'it', time_zone: 'Mars/Sea' },
      { language: 'de', time_zone: 'UTC' }
    ]) {
      assert.strictEqual((await call('admin', 'post', '/telegram/link', wrong)).status, 400);
    }
    assert.strictEqual((await call('member', 'post', '/telegram/link', {})).status, 403);
    assert.deepStrictEqual((await call('admin', 'get', '/telegram/link')).body, { state: 'none' });

    says(66, '/start');
    says(66, `/start ${'x'.repeat(22)}`);
    const code = await link('admin', 5, {
      first_name: 'An\u202ena',
      last_name: 'B @x\uFF20y',
      username: 'anna_b'
    });
    const { rows } = await pool.query('SELECT * FROM telegram_links');
    assert.ok(!JSON.stringify(rows).includes(code), 'only its hash is kept');
    assert.strictEqual((await call('admin', 'post', '/telegram/link/confirm')).status, 409, 'nobody came yet');
    says(67, `/start ${code}`, { first_name: 'Late' });
    assert.deepStrictEqual((await call('admin', 'get', '/telegram/link')).body, {
      state: 'came',
      name: 'Anna B xy',
      username: 'anna_b'
    });
    assert.deepStrictEqual(
      written.map(([chat]) => chat),
      [5],
      'nobody else gets an answer'
    );
    assert.strictEqual((await pool.query('SELECT 1 FROM alert_browsers')).rowCount, 0, 'not before the yes');
    assert.strictEqual((await call('owner', 'post', '/telegram/link/confirm')).status, 409, 'it is the link of admin');

    const { id, outcome } = (await call('admin', 'post', '/telegram/link/confirm')).body;
    assert.strictEqual(outcome, 'sent');
    assert.match(written.at(-1)[1], /^Gli avvisi funzionano\n/);
    assert.strictEqual((await call('admin', 'post', '/telegram/link/confirm')).status, 409, 'once');
    const mine = (await call('admin', 'get', '')).body;
    assert.deepStrictEqual(
      mine.browsers.map((b) => [b.id, b.way, b.label]),
      [[id, 'telegram', 'Telegram']]
    );
    assert.deepStrictEqual([mine.anybody_hears, mine.phone_hears], [true, true]);
    const kept = await pool.query('SELECT * FROM alert_browsers');
    assert.ok(!/anna|Anna/.test(JSON.stringify(kept.rows)), 'the name is not kept');

    // Another chat of theirs takes its place.
    await pool.query(
      `INSERT INTO alert_browsers (id, organization_id, user_id, endpoint_hash, subscription, label, language)
       SELECT 'alr-full-' || n, organization_id, user_id, 'full-' || n, subscription, 'Full', language
         FROM alert_browsers, generate_series(1, 19) n WHERE id = $1`,
      [id]
    );
    await link('admin', 6, { first_name: 'Anna' });
    assert.deepStrictEqual((await call('admin', 'get', '/telegram/link')).body, {
      state: 'came',
      name: 'Anna',
      username: null
    });
    assert.strictEqual(
      (await call('admin', 'post', '/telegram/link/confirm')).status,
      200,
      'also with every place taken'
    );
    await pool.query("DELETE FROM alert_browsers WHERE label = 'Full'");
    assert.strictEqual((await call('admin', 'get', '')).body.browsers.length, 1);
  });

  it('links no group, and nothing after the time is over or after a no', async () => {
    await setBot();
    const { url } = (await call('admin', 'post', '/telegram/link', { language: 'en', time_zone: 'UTC' })).body;
    says(-5, `/start ${new URL(url).searchParams.get('start')}`, { first_name: 'Anna' }, 'group');
    assert.deepStrictEqual((await call('admin', 'get', '/telegram/link')).body, { state: 'waiting' });
    await link('admin', 5);
    await pool.query("UPDATE telegram_links SET expires_at = NOW() - INTERVAL '1 second'");
    assert.deepStrictEqual((await call('admin', 'get', '/telegram/link')).body, { state: 'none' });
    await link('admin', 5);
    assert.strictEqual((await call('admin', 'get', '/telegram/link')).body.state, 'came');
    await call('admin', 'delete', '/telegram/link');
    assert.strictEqual((await call('admin', 'post', '/telegram/link/confirm')).status, 409);
    assert.strictEqual((await pool.query('SELECT 1 FROM alert_browsers')).rowCount, 0);
  });

  it('has a name, in the console and in Telegram, that a new token does not take away', async () => {
    assert.strictEqual((await call('owner', 'put', '/telegram/name', { name: 'Casa' })).body.code, 'no_telegram_bot');
    await setBot();
    assert.strictEqual((await call('admin', 'put', '/telegram/name', { name: 'Casa' })).status, 403);
    for (const bad of [undefined, '', '  ', 'x'.repeat(65), 'Ca\u202esa']) {
      assert.strictEqual((await call('owner', 'put', '/telegram/name', { name: bad })).body.code, 'invalid_name');
    }
    const named = (await call('owner', 'put', '/telegram/name', { name: ' Casa ' })).body;
    assert.deepStrictEqual([named.telegram.name, named.renamed_there], ['Casa', true]);
    instead = { setMyName: 429 };
    const again = (await call('owner', 'put', '/telegram/name', { name: 'Casa mia' })).body;
    assert.deepStrictEqual([again.telegram.name, again.renamed_there], ['Casa mia', false]);
    instead = {};
    assert.strictEqual((await setBot(NEW_TOKEN)).body.telegram.name, 'Casa mia');
    assert.strictEqual((await setBot(OTHER_BOT, 'owner', OWN_PASSWORD, { replace: true })).body.telegram.name, null);
  });

  it('takes no code from somebody else than the chat belongs to', async () => {
    await setBot();
    await link('admin', 5, { id: 6, first_name: 'Anna' });
    assert.strictEqual((await call('admin', 'get', '/telegram/link')).body.state, 'waiting');
  });

  it('reads past what others wrote, one server at a time, and says what stands in the way', async () => {
    await setBot();
    for (let i = 0; i < 45; i++) says(66, 'hello');
    await link('admin', 5);
    await pool.query("UPDATE telegram_bot SET reading_until = NOW() + INTERVAL '1 minute'");
    assert.strictEqual((await call('admin', 'get', '/telegram/link')).body.state, 'waiting');
    assert.strictEqual(inbox.length, 46, 'another server is at it');
    await rested();
    assert.strictEqual((await call('admin', 'get', '/telegram/link')).body.state, 'came');
    await call('admin', 'post', '/telegram/link', { language: 'en', time_zone: 'UTC' });
    for (const [code, trouble] of [
      [409, 'telegram_bot_in_use'],
      [500, 'telegram_no_answer'],
      [new Error(), 'telegram_no_answer'],
      [401, 'telegram_token_refused']
    ]) {
      await rested();
      instead = { getUpdates: code };
      assert.deepStrictEqual((await call('admin', 'get', '/telegram/link')).body, { state: 'waiting', trouble });
    }
    assert.strictEqual((await call('admin', 'get', '')).body.telegram.refused, true);
  });

  it('hears who comes long after the last one, though Telegram counts its messages anew', async () => {
    await setBot();
    await linked('owner', 7);
    // After a week with nothing new the next number is any number, also a lower one.
    updates = 3;
    await link('admin', 5);
    await pool.query("UPDATE telegram_bot SET reading_until = NOW() - INTERVAL '8 days'");
    assert.strictEqual((await call('admin', 'get', '/telegram/link')).body.state, 'came');
  });

  const diskIsFull = () =>
    pool.query(
      `INSERT INTO server_disk (level, since, measured_at, free_bytes, total_bytes) VALUES ('full', NOW(), NOW(), 1, 2)`
    );

  it('tells who may hear it, once, and forgets who blocked the bot', async () => {
    await setBot();
    await linked('admin', 5);
    await linked('owner', 6);
    written = [];
    await diskIsFull();
    await AlertService.sweep();
    await AlertService.sweep();
    assert.strictEqual(written.length, 1);
    assert.strictEqual(written[0][0], 6, 'the disk of the server is for whoever runs it');
    assert.match(
      written[0][1],
      /^Il disco del tuo server NeroNet si sta riempiendo\nApri NeroNet .*\n\nNeroNet non chiede/s
    );

    instead = { sendMessage: 403 };
    const { browsers } = (await call('owner', 'get', '')).body;
    assert.deepStrictEqual((await call('owner', 'post', `/browser/${browsers[0].id}/trial`)).body, { outcome: 'gone' });
    assert.deepStrictEqual((await call('owner', 'get', '')).body.browsers, []);
    // Who leaves hears nothing more.
    await pool.query("DELETE FROM memberships WHERE id = 'mem-tg-admin'");
    assert.strictEqual((await pool.query('SELECT 1 FROM alert_browsers')).rowCount, 0);
    await pool.query(
      `INSERT INTO memberships (id, user_id, organization_id, role) VALUES ('mem-tg-admin', 'usr-tg-admin', '${ORG}', 'admin')`
    );
  });

  it('says that the token ended, and goes on with a new one of the same bot', async () => {
    await setBot();
    const { id } = await linked('owner', 6);
    bots = { [NEW_TOKEN]: 'home_alerts_bot', [OTHER_BOT]: 'second_bot' };
    assert.deepStrictEqual((await call('owner', 'post', `/browser/${id}/trial`)).body, { outcome: 'failed' });
    assert.strictEqual((await call('owner', 'get', '')).body.telegram.refused, true);
    assert.strictEqual((await setBot(NEW_TOKEN)).status, 200);
    assert.deepStrictEqual((await call('owner', 'post', `/browser/${id}/trial`)).body, { outcome: 'sent' });
    // Nobody loses the chats by a slip: another bot in its place is asked about, and nothing changed until then.
    const asked = await setBot(OTHER_BOT);
    assert.deepStrictEqual(
      [asked.status, asked.body.code, asked.body.bots],
      [409, 'telegram_other_bot', { now: 'home_alerts_bot', next: 'second_bot' }]
    );
    assert.strictEqual((await call('owner', 'get', '')).body.browsers.length, 1);
    // Another bot cannot write into the same chats.
    assert.strictEqual((await setBot(OTHER_BOT, 'owner', OWN_PASSWORD, { replace: true })).status, 200);
    assert.deepStrictEqual((await call('owner', 'get', '')).body.browsers, []);
  });

  it('is forgotten with every chat, and its token was never in a line of the log', async () => {
    await setBot();
    await linked('admin', 5);
    assert.strictEqual((await call('admin', 'delete', '/telegram')).status, 403);
    const without = await call('owner', 'delete', '/telegram');
    assert.deepStrictEqual([without.status, without.body.code], [400, 'own_password_needed']);
    assert.strictEqual((await pool.query('SELECT 1 FROM alert_browsers')).rowCount, 1);
    const own = { current_password: OWN_PASSWORD };
    assert.deepStrictEqual((await call('owner', 'delete', '/telegram', own)).body, { telegram: null });
    assert.strictEqual((await call('owner', 'delete', '/telegram', own)).status, 404);
    for (const table of ['telegram_bot', 'telegram_links', 'alert_browsers']) {
      assert.strictEqual((await pool.query(`SELECT 1 FROM ${table}`)).rowCount, 0, table);
    }
    await settleAuditWrites();
    const { rows } = await pool.query('SELECT * FROM audit_events WHERE organization_id = $1', [ORG]);
    assert.ok(rows.some((r) => r.event_type === 'TELEGRAM_BOT_SET'));
    assert.ok(!/A{30}|B{30}|C{30}|E{30}/.test(JSON.stringify(rows) + lines.join('\n')));
  });
});
