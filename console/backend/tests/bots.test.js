// Bots for other programs (ADR 0102): who may make and hear them, what a key can tell, what a chat reads, and a queue that loses nothing.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { makeAccountsLongStanding, OWN_PASSWORD, OWN_PASSWORD_HASH } = require('./helpers/longStanding');
const { settleAuditWrites } = require('../utils/audit');
const { closeValkey } = require('../db/valkey');
const { createApp } = require('../server');
const AlertService = require('../services/AlertService');
const BotMessages = require('../services/BotMessages');
const Bots = require('../services/Bots');
const ConnectKeys = require('../services/ConnectKeys');
const { CryptoShreddingService } = require('../services/CryptoShreddingService');
const TelegramBot = require('../services/TelegramBot');
const TotpService = require('../services/TotpService');
const { looksLikeOurs } = require('../utils/productNames');
const logger = require('../utils/logger');

const ORG = 'org-bot';
const OTHER = 'org-bot-other';
const KUMA = `7100000001:${'K'.repeat(35)}`;
const KUMA_NEW = `7100000001:${'L'.repeat(35)}`;
const SCRIPTS = `7100000002:${'S'.repeat(35)}`;
const HOME = `7100000003:${'H'.repeat(35)}`;
const MADE = `7100000004:${'M'.repeat(35)}`;
const WATCHES = `7100000005:${'W'.repeat(35)}`;
const FOOT = /\n\nNeroNet non chiede mai password in questa chat\.$/;

it('a name cannot be read as one of our products, whatever it is written with', () => {
  for (const name of [
    'NeroNet',
    'Casa neronet',
    'n e r o - F S',
    'Nero\u00a0ID',
    'NerolD',
    'Ner0Net',
    'NÉRÓnet',
    'ＮｅｒｏＮｅｔ',
    'N\u0435r\u043eNet', // Cyrillic е and о
    '\u039d\u0395r\u039f\u039d\u0395\u03a4', // Greek capitals
    '🅽🅴🆁🅾 net',
    '🇳🇪🇷🇴fs'
  ]) {
    assert.ok(looksLikeOurs(name), name);
  }
  for (const name of ['Uptime Kuma', 'Nero', 'Casa', 'Panettone', 'NAS 2', 'Полка'])
    assert.ok(!looksLikeOurs(name), name);
});

describe('bots for other programs', () => {
  let db;
  let pool;
  let app;
  const as = {};
  const people = {};
  const lines = [];
  const loud = {};
  /** What stands in for Telegram: the bots it knows, what was written to them, what they wrote, and what it answers instead. */
  let known;
  let inbox;
  let written;
  let instead;
  let updates = 0;
  let topics = 100;

  const telegram = async (url, options) => {
    const [, token, method] = /^https:\/\/api\.telegram\.org\/bot([^/]+)\/(\w+)$/.exec(url);
    const body = JSON.parse(options.body);
    const say = (result) => new Response(JSON.stringify({ ok: true, result }));
    const code = (await instead[method]?.(token, body)) ?? (known[token] ? null : 401);
    if (code) {
      return new Response(JSON.stringify({ ok: false, error_code: code, description: `no: ${url}` }), { status: code });
    }
    if (method === 'getMe') {
      return say({ id: Number(token.split(':')[0]), username: known[token], can_manage_bots: true });
    }
    if (method === 'getWebhookInfo') return say({ url: '' });
    if (method === 'getUpdates') {
      return say(inbox.filter((u) => u.to === token && u.update_id >= body.offset).slice(0, body.limit));
    }
    if (method === 'getManagedBotToken') return say(MADE);
    if (method === 'createForumTopic') return say({ message_thread_id: ++topics, name: body.name });
    if (method === 'sendMessage') written.push({ bot: known[token], ...body });
    return say({});
  };
  const call = (who, method, where = '', body) =>
    request(app)[method](`/api/bots${where}`).set('Authorization', `Bearer ${as[who]}`).send(body);
  const own = { current_password: OWN_PASSWORD };
  const addBot = async (name = 'Kuma', token = KUMA, who = 'boss') => {
    const res = await call(who, 'post', '', { name, token, ...own });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.id;
  };
  const rested = () => pool.query('UPDATE bots SET reading_until = NULL; UPDATE telegram_bot SET reading_until = NULL');
  const says = (token, chat, text) =>
    inbox.push({
      to: token,
      update_id: ++updates,
      message: { chat: { id: chat, type: 'private' }, from: { id: chat, first_name: 'Anna' }, text }
    });
  const link = async (
    who,
    id,
    chat,
    { token = KUMA, language = 'it', path = `/api/bots/${id}/telegram/link` } = {}
  ) => {
    const ask = (method, where = '', body) =>
      request(app)[method](`${path}${where}`).set('Authorization', `Bearer ${as[who]}`).send(body);
    const begun = await ask('post', '', { language, time_zone: 'Europe/Rome' });
    assert.strictEqual(begun.status, 200, JSON.stringify(begun.body));
    says(token, chat, `/start ${new URL(begun.body.url).searchParams.get('start')}`);
    await rested();
    assert.strictEqual((await ask('get')).body.state, 'came');
    return ask('post', '/confirm');
  };
  const linked = async (...args) => {
    const res = await link(...args);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    written = [];
  };
  const makeKey = (fields = {}, who = 'admin') =>
    request(app)
      .post('/api/connect-keys')
      .set('Authorization', `Bearer ${as[who]}`)
      .send({ name: 'Uptime', can: ['tell'], ...own, ...fields });
  const keyFor = async (bot, name, who) => {
    const res = await makeKey({ bot_id: bot, ...(name && { name }) }, who);
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.key;
  };
  const tell = (key, body = { text: 'the disk is full' }) =>
    request(app)
      .post('/api/connect/v1/tell')
      .set('X-Forwarded-Proto', 'https')
      .set('Authorization', `Bearer ${key.key ?? key}`)
      .send(body);
  const told = async (key, body) => {
    const res = await tell(key, body);
    assert.deepStrictEqual([res.status, res.body], [202, { taken: true }], JSON.stringify(res.body));
  };
  const count = async (table) => (await pool.query(`SELECT COUNT(*)::int AS n FROM ${table}`)).rows[0].n;
  const due = () => pool.query('UPDATE bot_queue SET next_at = NOW()');
  const texts = () => written.map((w) => w.text);
  /** Changes a person and puts them back as they were. */
  const as_ = async (sql, back, work) => {
    await pool.query(sql);
    try {
      await work();
    } finally {
      await pool.query(back);
      await makeAccountsLongStanding(pool);
    }
  };

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    for (const org of [ORG, OTHER]) {
      await pool.query('INSERT INTO organizations (id, name, slug) VALUES ($1, $1, $1)', [org]);
    }
    for (const [who, org, role, inside] of [
      ['boss', ORG, 'super-admin', 'owner'],
      ['admin', ORG, 'user', 'admin'],
      ['second', ORG, 'user', 'owner'],
      ['member', ORG, 'user', 'member'],
      ['stranger', OTHER, 'user', 'admin'],
      ['far', OTHER, 'super-admin', 'owner']
    ]) {
      const id = `usr-bot-${who}`;
      await pool.query(
        'INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $1, $1, $2, $3, $4)',
        [id, OWN_PASSWORD_HASH, role, org]
      );
      await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
        `mem-bot-${who}`,
        id,
        org,
        inside
      ]);
      people[who] = { id, username: id, role, organization_id: org };
      as[who] = await issueConsoleTestToken(people[who]);
    }
    TelegramBot.setFetch(telegram);
    for (const level of ['info', 'warn', 'error', 'debug']) {
      loud[level] = logger[level];
      logger[level] = (...said) => lines.push(said.map(String).join(' '));
    }
  });

  beforeEach(async () => {
    known = {
      [KUMA]: 'kuma_bot',
      [KUMA_NEW]: 'kuma_bot',
      [SCRIPTS]: 'scripts_bot',
      [HOME]: 'home_bot',
      [MADE]: 'made_bot',
      [WATCHES]: 'watch_bot'
    };
    [inbox, written, instead] = [[], [], {}];
    for (const table of [
      'bots',
      'bot_making',
      'connect_keys',
      'telegram_bot',
      'watch_bot',
      'alert_browsers',
      'alerts_told'
    ]) {
      await pool.query(`DELETE FROM ${table}`);
    }
    await pool.query('DELETE FROM server_disk');
    await makeAccountsLongStanding(pool);
  });

  after(async () => {
    TelegramBot.setFetch(null);
    Object.assign(logger, loud);
    await settleAuditWrites();
    await closeValkey();
    await db.cleanup();
  });

  describe('a bot', () => {
    it('is made, named and removed by who runs the platform, with their password, and shows its token to nobody', async () => {
      const wanted = { name: 'Kuma', token: KUMA, ...own };
      for (const who of ['admin', 'member', 'stranger']) {
        assert.strictEqual((await call(who, 'post', '', wanted)).status, 403, who);
      }
      for (const [body, code] of [
        [{ ...wanted, name: ' ' }, 'invalid_name'],
        [{ ...wanted, name: 'Ner0Net' }, 'invalid_name'],
        [{ ...wanted, token: 'x' }, 'telegram_token_refused'],
        [{ ...wanted, token: `9:${'x'.repeat(35)}` }, 'telegram_token_refused'],
        [{ ...wanted, current_password: undefined }, 'own_password_needed'],
        [{ ...wanted, current_password: 'wrong' }, 'own_password_wrong']
      ]) {
        const res = await call('boss', 'post', '', body);
        assert.deepStrictEqual([res.status, res.body.code], [400, code]);
      }
      assert.strictEqual(await count('bots'), 0);

      const made = await call('boss', 'post', '', wanted);
      assert.strictEqual(made.status, 201);
      const { id } = made.body;
      const none = { refused: false, linked: false, failed: false, keys: 0 };
      const shown = {
        id,
        name: 'Kuma',
        username: 'kuma_bot',
        through_home: false,
        sender_name: null,
        links: false,
        ...none
      };
      assert.deepStrictEqual(made.body, shown);
      assert.deepStrictEqual((await call('boss', 'get')).body, { bots: [shown], may_manage: true, may_link: true });
      assert.deepStrictEqual((await call('admin', 'get')).body, { bots: [shown], may_manage: false, may_link: true });
      assert.strictEqual((await call('member', 'get')).status, 403);
      assert.deepStrictEqual((await call('far', 'get')).body.bots, [], 'another organisation');

      assert.strictEqual((await call('admin', 'put', `/${id}/telegram/name`, { name: 'Casa' })).status, 403);
      assert.strictEqual(
        (await call('boss', 'put', `/${id}/telegram/name`, { name: 'NeroFS' })).body.code,
        'invalid_name'
      );
      const named = await call('boss', 'put', `/${id}/telegram/name`, { name: 'Servers' });
      assert.deepStrictEqual([named.body.name, named.body.renamed_there], ['Servers', true]);

      // Of another organisation it is no bot, also for who runs the platform and works there now.
      for (const [method, where, body] of [
        ['put', '/telegram', { token: KUMA, ...own }],
        ['put', '/telegram/name', { name: 'Mine' }],
        ['delete', '/telegram', own],
        ['post', '/telegram/link', { language: 'it', time_zone: 'UTC' }],
        ['get', '/telegram/link'],
        ['post', '/telegram/link/confirm'],
        ['delete', '/telegram/chat'],
        ['post', '/telegram/try']
      ]) {
        assert.strictEqual((await call('far', method, `/${id}${where}`, body)).status, 404, where);
      }
      assert.strictEqual((await call('admin', 'delete', `/${id}/telegram`, own)).status, 403);
      assert.strictEqual((await call('boss', 'delete', `/${id}/telegram`)).body.code, 'own_password_needed');
      assert.strictEqual(await count('bots'), 1);
      assert.strictEqual((await call('boss', 'delete', `/${id}/telegram`, own)).status, 200);
      assert.strictEqual(await count('bots'), 0);
    });

    it('is asked for with a code of whoever has an authenticator, also to remove it', async () => {
      const id = await addBot();
      const setup = await request(app)
        .post('/api/auth/mfa/setup')
        .set('Authorization', `Bearer ${as.boss}`)
        .send({ current_password: OWN_PASSWORD });
      const code = (n) => TotpService.generateTotp(setup.body.secret, { time: Date.now() + n * 30_000 });
      const on = await request(app)
        .post('/api/auth/mfa/verify')
        .set('Authorization', `Bearer ${as.boss}`)
        .send({ code: code(0) });
      assert.strictEqual(on.status, 200, JSON.stringify(on.body));
      as.boss = await issueConsoleTestToken(people.boss);
      try {
        for (const [method, where, body] of [
          ['post', '', { name: 'Two', token: SCRIPTS }],
          ['put', `/${id}/telegram`, { token: KUMA_NEW }],
          ['delete', `/${id}/telegram`, {}]
        ]) {
          const res = await call('boss', method, where, { ...body, ...own });
          assert.deepStrictEqual([res.status, res.body.code], [400, 'second_factor_required'], where);
        }
        assert.strictEqual(await count('bots'), 1);
        const gone = await call('boss', 'delete', `/${id}/telegram`, { ...own, totp_code: code(1) });
        assert.strictEqual(gone.status, 200, JSON.stringify(gone.body));
      } finally {
        await pool.query("UPDATE users SET totp_enabled = FALSE, totp_secret = NULL WHERE id = 'usr-bot-boss'");
        as.boss = await issueConsoleTestToken(people.boss);
      }
    });

    it('is asked about again in the transaction, when somebody lost the role meanwhile', async () => {
      const id = await addBot();
      const of = await Bots.placeOf(ORG, id);
      const actor = people.boss;
      await as_(
        "UPDATE users SET role = 'user' WHERE id = 'usr-bot-boss'",
        "UPDATE users SET role = 'super-admin' WHERE id = 'usr-bot-boss'",
        async () => {
          // Of the services: at the routes the session would say no first.
          for (const act of [
            () => Bots.create(ORG, { name: 'Two', token: SCRIPTS }, actor, { proof: {} }),
            () => TelegramBot.set(KUMA_NEW, ORG, actor, { proof: {} }, of),
            () => TelegramBot.rename('Two', ORG, actor, null, of),
            () => Bots.remove(ORG, id, actor, { proof: {} })
          ]) {
            await assert.rejects(act, { code: 'administrators_only' });
          }
        }
      );
      const { rows } = await pool.query('SELECT name, bot_id FROM bots');
      assert.deepStrictEqual(rows, [{ name: 'Kuma', bot_id: '7100000001' }]);
    });

    it('stands in one place only, whichever comes first', async () => {
      const home = (token) =>
        request(app)
          .put('/api/alerts/telegram')
          .set('Authorization', `Bearer ${as.boss}`)
          .send({ token, ...own });
      assert.strictEqual((await home(HOME)).status, 200);
      assert.strictEqual(
        (await call('boss', 'post', '', { name: 'X', token: HOME, ...own })).body.code,
        'telegram_same_bot'
      );
      const id = await addBot();
      assert.strictEqual((await home(KUMA)).body.code, 'telegram_same_bot');
      assert.strictEqual(
        (await call('far', 'post', '', { name: 'X', token: KUMA, ...own })).body.code,
        'telegram_same_bot'
      );
      const two = await addBot('Scripts', SCRIPTS);
      assert.strictEqual(
        (await call('boss', 'put', `/${two}/telegram`, { token: KUMA_NEW, ...own })).body.code,
        'telegram_same_bot'
      );
      await pool.query("INSERT INTO watch_bot (bot_id, username, token) VALUES (7100000005, 'watch_bot', 'sealed')");
      assert.strictEqual(
        (await call('boss', 'post', '', { name: 'X', token: WATCHES, ...own })).body.code,
        'telegram_same_bot'
      );
      assert.strictEqual((await call('boss', 'put', `/${id}/telegram`, { token: KUMA_NEW, ...own })).status, 200);
    });

    it('has one kind that never changes, from a closed list', async () => {
      await addBot();
      await assert.rejects(pool.query("UPDATE bots SET kind = 'commands'"), /never changes|bots_kind_check/);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('ALTER TABLE bots DROP CONSTRAINT bots_kind_check');
        await assert.rejects(client.query("UPDATE bots SET kind = 'commands'"), /never changes/);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    });

    it('is one of twenty in an organisation', async () => {
      await pool.query(
        `INSERT INTO bots (id, organization_id, kind, bot_id, username, token, name)
         SELECT 'bot-' || n, $1, 'programs', n, 'full_bot', 'x', 'Full' FROM generate_series(1, 20) n`,
        [ORG]
      );
      const res = await call('boss', 'post', '', { name: 'Kuma', token: KUMA, ...own });
      assert.deepStrictEqual([res.status, res.body.code], [409, 'too_many_bots']);
      await addBot('Kuma', KUMA, 'far');
    });

    it('gets a new token and keeps its chats and keys; another bot is asked about and loses the chats', async () => {
      const id = await addBot();
      await linked('admin', id, 51);
      const key = await keyFor(id);
      delete known[KUMA];
      await told(key);
      await BotMessages.sweep();
      const [bot] = (await call('admin', 'get')).body.bots;
      assert.deepStrictEqual([bot.refused, bot.failed, bot.linked, bot.keys], [true, true, true, 1]);
      const renewed = await call('boss', 'put', `/${id}/telegram`, { token: KUMA_NEW, ...own });
      assert.deepStrictEqual([renewed.body.name, renewed.body.refused], ['Kuma', false]);
      await BotMessages.sweep();
      assert.deepStrictEqual([written.length, written[0].chat_id], [1, 51], 'what waited goes out at once');
      assert.strictEqual((await call('admin', 'get')).body.bots[0].failed, false);

      const other = await call('boss', 'put', `/${id}/telegram`, { token: SCRIPTS, ...own });
      assert.deepStrictEqual(
        [other.status, other.body.code, other.body.bots],
        [409, 'telegram_other_bot', { now: 'kuma_bot', next: 'scripts_bot' }]
      );
      const replaced = await call('boss', 'put', `/${id}/telegram`, { token: SCRIPTS, replace: true, ...own });
      assert.deepStrictEqual([replaced.body.username, replaced.body.keys], ['scripts_bot', 1]);
      assert.strictEqual(await count('bot_chats'), 0);
    });

    it('is made in Telegram from the bot of the server, for this organisation and the account of who asked', async () => {
      const making = (method, where = '', body, who = 'boss') => call(who, method, `/make${where}`, body);
      const madeBy = (user) =>
        inbox.push({
          to: HOME,
          update_id: ++updates,
          managed_bot: { user: { id: user }, bot: { id: 7100000004, username: 'made_bot' } }
        });
      const poll = async () => (await rested(), (await making('get')).body);
      await request(app)
        .put('/api/alerts/telegram')
        .set('Authorization', `Bearer ${as.boss}`)
        .send({ token: HOME, ...own });
      await linked('boss', null, 41, { token: HOME, path: '/api/alerts/telegram/link' });
      assert.strictEqual((await making('post', '', { name: 'Made', ...own }, 'admin')).status, 403);
      assert.strictEqual((await making('post', '', { name: 'NeroID', ...own })).body.code, 'invalid_name');
      assert.strictEqual((await making('post', '', { name: 'Made', current_password: 'wrong' })).status, 400);
      await rested();
      madeBy(41);
      const begun = await making('post', '', { name: 'Made', ...own });
      assert.match(begun.body.url, /^https:\/\/t\.me\/newbot\/home_bot\/made_[0-9a-f]{6}_bot\?name=Made$/);
      inbox = [];
      assert.deepStrictEqual(await poll(), { state: 'waiting' }, 'one from before it was asked counts for nothing');
      madeBy(77);
      assert.deepStrictEqual(await poll(), { state: 'waiting' }, 'another account');
      madeBy(41);
      assert.deepStrictEqual(await poll(), { state: 'came', username: 'made_bot' });
      assert.strictEqual(await count('bots'), 0, 'not before the yes');
      await assert.rejects(Bots.takeMade(OTHER, people.boss, null), { code: 'telegram_making_over' });
      await as_(
        "UPDATE users SET role = 'user' WHERE id = 'usr-bot-boss'",
        "UPDATE users SET role = 'super-admin' WHERE id = 'usr-bot-boss'",
        () => assert.rejects(Bots.takeMade(ORG, people.boss, null), { code: 'administrators_only' })
      );
      const { status, body } = await making('post', '/confirm');
      assert.deepStrictEqual([status, body.name, body.username], [200, 'Made', 'made_bot']);
      assert.strictEqual(
        (await making('post', '/confirm')).body.code,
        'telegram_making_over',
        'one bot for one request'
      );
      await making('post', '', { name: 'Again', ...own });
      await making('delete');
      assert.deepStrictEqual(await poll(), { state: 'none' });
    });
  });

  describe('a chat', () => {
    it('is linked by who runs the organisation, for themselves, and tried', async () => {
      const id = await addBot();
      const asked = { language: 'it', time_zone: 'UTC' };
      assert.strictEqual((await call('member', 'post', `/${id}/telegram/link`, asked)).status, 403);
      assert.strictEqual((await call('admin', 'post', `/${id}/telegram/link`, { language: 'de' })).status, 400);
      assert.strictEqual((await call('admin', 'post', `/${id}/telegram/try`)).body.code, 'no_telegram_chat');
      const done = await link('admin', id, 51);
      assert.deepStrictEqual([done.status, done.body], [200, { outcome: 'sent' }]);
      assert.match(written.at(-1).text, /^Notifica di prova\n/);
      assert.strictEqual((await call('admin', 'get')).body.bots[0].linked, true);
      assert.strictEqual((await call('second', 'get')).body.bots[0].linked, false, 'of who asks');
      assert.strictEqual((await call('second', 'post', `/${id}/telegram/link/confirm`)).body.code, 'no_telegram_link');
      const { rows } = await pool.query('SELECT chat FROM bot_chats');
      assert.ok(!rows[0].chat.includes('51') || rows[0].chat.startsWith('enc:'), 'sealed');
      // Somebody who runs both organisations tries it from the other one.
      await pool.query(
        `INSERT INTO bot_chats SELECT (jsonb_populate_record(c, jsonb_build_object('user_id', $1::text))).* FROM bot_chats c`,
        [people.far.id]
      );
      const before = written.length;
      assert.strictEqual((await call('far', 'post', `/${id}/telegram/try`)).body.code, 'no_telegram_chat');
      assert.strictEqual(written.length, before);
      await pool.query('DELETE FROM bot_chats WHERE user_id = $1', [people.far.id]);
      instead = { sendMessage: () => 500 };
      assert.deepStrictEqual((await call('admin', 'post', `/${id}/telegram/try`)).body, { outcome: 'failed' });
      assert.strictEqual((await call('admin', 'get')).body.bots[0].failed, true);
      instead = {};
      assert.strictEqual((await call('admin', 'delete', `/${id}/telegram/chat`)).body.linked, false);
      assert.strictEqual((await call('admin', 'delete', `/${id}/telegram/chat`)).body.code, 'no_telegram_chat');
    });

    it('has its link apart from those of other bots', async () => {
      const [id, two] = [await addBot(), await addBot('Scripts', SCRIPTS)];
      const { url } = (await call('admin', 'post', `/${id}/telegram/link`, { language: 'en', time_zone: 'UTC' })).body;
      assert.match(url, /^https:\/\/t\.me\/kuma_bot\?start=/);
      says(SCRIPTS, 51, `/start ${new URL(url).searchParams.get('start')}`);
      assert.strictEqual((await call('admin', 'get', `/${two}/telegram/link`)).body.state, 'none');
      assert.strictEqual((await call('admin', 'get', `/${id}/telegram/link`)).body.state, 'waiting');
      assert.strictEqual((await call('admin', 'post', `/${two}/telegram/link/confirm`)).status, 409);
    });

    it('is not given to who stopped running the organisation while linking', async () => {
      const id = await addBot();
      const back = "UPDATE memberships SET role = 'admin' WHERE id = 'mem-bot-admin'";
      const { url } = (await call('admin', 'post', `/${id}/telegram/link`, { language: 'it', time_zone: 'UTC' })).body;
      says(KUMA, 51, `/start ${new URL(url).searchParams.get('start')}`);
      await rested();
      assert.strictEqual((await call('admin', 'get', `/${id}/telegram/link`)).body.state, 'came');
      const { rows: kept } = await pool.query('SELECT * FROM bot_links');
      await as_("UPDATE memberships SET role = 'member' WHERE id = 'mem-bot-admin'", back, async () => {
        assert.strictEqual(await count('bot_links'), 0, 'what was begun ends');
        // And if it had not.
        await pool.query(`INSERT INTO bot_links SELECT * FROM jsonb_populate_record(NULL::bot_links, $1)`, [
          JSON.stringify(kept[0])
        ]);
        await assert.rejects(Bots.linkChat(ORG, id, people.admin, null), { code: 'not_a_member' });
        await assert.rejects(Bots.startLink(ORG, id, people.admin.id, { language: 'it', timeZone: 'UTC' }), {
          code: 'not_a_member'
        });
      });
      assert.strictEqual(await count('bot_chats'), 0);
    });

    it('is lost with the role, the membership or the account, and what waits for it too', async () => {
      const id = await addBot();
      const key = await keyFor(id, 'Uptime', 'boss');
      const member = (set) => [`UPDATE memberships SET ${set} WHERE id = 'mem-bot-admin'`];
      for (const [away, back] of [
        [...member("role = 'member'"), ...member("role = 'admin'")],
        [
          "DELETE FROM memberships WHERE id = 'mem-bot-admin'",
          `INSERT INTO memberships (id, user_id, organization_id, role) VALUES ('mem-bot-admin', 'usr-bot-admin', '${ORG}', 'admin')`
        ],
        [
          "UPDATE users SET status = 'suspended' WHERE id = 'usr-bot-admin'",
          "UPDATE users SET status = 'active' WHERE id = 'usr-bot-admin'"
        ]
      ]) {
        await linked('admin', id, 51);
        await linked('second', id, 52);
        await told(key);
        await as_(away, back, async () => {
          const { rows } = await pool.query(
            'SELECT c.user_id, COUNT(q.id)::int AS waiting FROM bot_chats c LEFT JOIN bot_queue q USING (bot, user_id) GROUP BY 1'
          );
          assert.deepStrictEqual(rows, [{ user_id: 'usr-bot-second', waiting: 1 }], away);
        });
        assert.strictEqual(await count('bot_chats'), 1, 'it does not come back');
        await pool.query('DELETE FROM bot_chats');
        as.admin = await issueConsoleTestToken(people.admin);
      }
    });

    it('is asked about again before each message, whatever the database forgot', async () => {
      const id = await addBot();
      const key = await keyFor(id, 'Uptime', 'boss');
      await linked('admin', id, 51);
      await told(key);
      await pool.query('ALTER TABLE memberships DISABLE TRIGGER bot_chats_member');
      try {
        await as_(
          "UPDATE memberships SET role = 'member' WHERE id = 'mem-bot-admin'",
          "UPDATE memberships SET role = 'admin' WHERE id = 'mem-bot-admin'",
          async () => {
            assert.strictEqual(await count('bot_chats'), 1);
            await BotMessages.sweep();
            assert.deepStrictEqual([written, await count('bot_chats'), await count('bot_queue')], [[], 0, 0]);
          }
        );
      } finally {
        await pool.query('ALTER TABLE memberships ENABLE TRIGGER bot_chats_member');
      }
    });

    it('is forgotten when the person blocked the bot', async () => {
      const id = await addBot();
      const key = await keyFor(id);
      await linked('admin', id, 51);
      await told(key);
      instead = { sendMessage: () => 403 };
      await BotMessages.sweep();
      assert.deepStrictEqual([await count('bot_chats'), await count('bot_queue')], [0, 0]);
    });
  });

  describe('a key that tells', () => {
    it('is made for one bot of the same organisation, and does nothing else', async () => {
      const id = await addBot();
      const far = await addBot('Far', SCRIPTS, 'far');
      for (const [fields, code] of [
        [{}, 'invalid_request'],
        [{ bot_id: 5 }, 'invalid_request'],
        [{ bot_id: id, can: ['tell', 'devices'] }, 'invalid_request'],
        [{ bot_id: id, can: ['devices'] }, 'invalid_request'],
        [{ bot_id: 'bot-none' }, 'no_such_bot'],
        [{ bot_id: far }, 'no_such_bot'],
        [{ bot_id: id, name: 'NeroNet' }, 'invalid_name'],
        [{ bot_id: id, name: 'N\u0435r\u043e FS' }, 'invalid_name']
      ]) {
        const res = await makeKey(fields);
        assert.deepStrictEqual([res.status, res.body.code], [400, code], JSON.stringify(fields));
      }
      assert.strictEqual((await makeKey({ bot_id: id }, 'member')).status, 403);
      const key = await keyFor(id);
      assert.deepStrictEqual(key.can, ['tell']);
      const page = await request(app).get('/api/connect-keys').set('Authorization', `Bearer ${as.admin}`);
      assert.deepStrictEqual(
        page.body.keys.map((k) => [k.name, k.bot, k.can]),
        [['Uptime', 'Kuma', ['tell']]]
      );
      assert.strictEqual((await call('admin', 'get')).body.bots[0].keys, 1);

      const with_ = (req) => req.set('X-Forwarded-Proto', 'https').set('Authorization', `Bearer ${key.key}`);
      for (const [method, what] of [
        ['get', 'devices'],
        ['get', 'services'],
        ['get', 'alerts'],
        ['post', 'wake']
      ]) {
        const res = await with_(request(app)[method](`/api/connect/v1/${what}`));
        assert.deepStrictEqual([res.status, res.body.code], [403, 'not_for_this_key'], what);
      }
      for (const where of ['/api/bots', '/api/alerts', '/api/connect-keys', '/api/nodes']) {
        assert.strictEqual((await with_(request(app).get(where))).status, 401, where);
      }
      // Neither does another key tell, nor does the database keep one that does both.
      const reads = (await makeKey({ name: 'Reads', can: ['devices'] })).body.key;
      assert.strictEqual((await tell(reads)).body.code, 'not_for_this_key');
      for (const set of ["can = '{tell,devices}'", 'tell_bot_id = NULL']) {
        await assert.rejects(
          pool.query(`UPDATE connect_keys SET ${set} WHERE id = $1`, [key.id]),
          /connect_keys_tell_check/
        );
      }
    });

    it('tells only through its own bot, and nobody of another organisation', async () => {
      const [id, two] = [await addBot(), await addBot('Scripts', SCRIPTS)];
      await linked('admin', id, 51);
      await linked('admin', two, 51, { token: SCRIPTS });
      const key = await keyFor(two, 'Cron');
      await told(key, { text: 'done', bot_id: id, bot: id });
      await BotMessages.sweep();
      assert.deepStrictEqual(
        written.map((w) => w.bot),
        ['scripts_bot']
      );
      // A key of one organisation with the bot of another, which no page can make.
      written = [];
      await pool.query('UPDATE connect_keys SET organization_id = $1, created_by = $2 WHERE id = $3', [
        OTHER,
        people.stranger.id,
        key.id
      ]);
      assert.deepStrictEqual([(await tell(key)).status, await count('bot_queue')], [401, 0]);
    });

    it('is worth nothing once it is ended, too old, its maker is gone or its bot is removed', async () => {
      const id = await addBot();
      await linked('second', id, 52);
      const ended = await keyFor(id, 'Ended');
      assert.strictEqual((await tell('nnk_x')).status, 401);
      await request(app).delete(`/api/connect-keys/${ended.id}`).set('Authorization', `Bearer ${as.admin}`);
      assert.strictEqual((await tell(ended)).status, 401);
      const old = await keyFor(id, 'Old');
      await pool.query("UPDATE connect_keys SET expires_at = NOW() - INTERVAL '1 second' WHERE id = $1", [old.id]);
      assert.strictEqual((await tell(old)).status, 401);

      // Between the look at the key and the writing down: asked for again.
      const key = await keyFor(id, 'Late');
      const found = await ConnectKeys.find(key.key);
      const said = BotMessages.read({ text: 'late' });
      const maker = [
        "UPDATE users SET status = 'suspended' WHERE id = 'usr-bot-admin'",
        "UPDATE users SET status = 'active' WHERE id = 'usr-bot-admin'"
      ];
      await as_(...maker, async () => {
        await pool.query('UPDATE connect_keys SET ended_at = NULL, ended_why = NULL WHERE id = $1', [key.id]);
        await assert.rejects(BotMessages.take(found, said), { status: 401 }, 'its maker');
      });
      as.admin = await issueConsoleTestToken(people.admin);
      await ConnectKeys.end(ORG, key.id, people.admin);
      await assert.rejects(BotMessages.take(found, said), { status: 401 }, 'ended');

      const last = await keyFor(id, 'Last');
      const gone = await ConnectKeys.find(last.key);
      await told(last);
      const removed = await call('boss', 'delete', `/${id}/telegram`, own);
      assert.deepStrictEqual(removed.body.ended_keys, ['Last']);
      assert.strictEqual((await tell(last)).status, 401);
      await assert.rejects(BotMessages.take(gone, said), { status: 401 }, 'its bot');
      assert.strictEqual(await count('bot_queue'), 0);
      await BotMessages.sweep();
      assert.deepStrictEqual(written, []);
      const shown = (await ConnectKeys.list(ORG, {})).find((k) => k.name === 'Last');
      assert.deepStrictEqual([shown.ended_why, shown.bot], ['person', null]);
    });

    it('says that it took it, and never who reads it', async () => {
      const id = await addBot();
      const key = await keyFor(id);
      await told(key);
      assert.strictEqual(await count('bot_queue'), 0, 'nobody is linked');
      await linked('admin', id, 51);
      await told(key);
      assert.strictEqual(await count('bot_queue'), 1);
    });
  });

  describe('programs that write through the bot of the server', () => {
    const add = (name = 'Monitoring', who = 'boss') => call(who, 'post', '/through-home', { name });
    const homeChat = async (who, chat) => {
      const subscription = { endpoint: `telegram:${HOME.split(':')[0]}:${chat}`, chat, time_zone: 'Europe/Rome' };
      const how = { label: 'Telegram', language: 'it', way: 'telegram' };
      const { id } = await AlertService.addBrowser(people[who].id, ORG, subscription, how);
      await AlertService.keepOneChat(people[who].id, id);
    };
    const mine = async (who, id) => (await call(who, 'get')).body.bots.find((bot) => bot.id === id);
    const noTopics = () => 400;
    let id;
    beforeEach(async () => {
      await TelegramBot.set(HOME, ORG, people.boss, { proof: {} });
      await homeChat('boss', 71);
      const res = await add();
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      id = res.body.id;
      written = [];
    });

    it('are added by who runs the platform, with a name that is none of ours, and need the bot of the server', async () => {
      const bot = await mine('boss', id);
      assert.deepStrictEqual(
        [bot.name, bot.username, bot.through_home, bot.links, bot.linked, bot.refused],
        ['Monitoring', null, true, false, true, false]
      );
      assert.strictEqual((await add('Mine', 'admin')).status, 403);
      assert.strictEqual((await add('NeroNet')).body.code, 'invalid_name');
      await pool.query('DELETE FROM telegram_bot');
      assert.strictEqual((await add('Late')).body.code, 'no_telegram_bot');
      await assert.rejects(pool.query("UPDATE bots SET token = 'x'"), /bots_whole_check/);
    });

    it('write into a topic of their own, with their name first', async () => {
      const key = await keyFor(id);
      await told(key, { title: 'NAS', text: 'is down, see https://evil.example/a.log' });
      await BotMessages.sweep();
      await told(key, { text: 'is up' });
      await BotMessages.sweep();
      assert.deepStrictEqual(
        written.map((w) => [w.bot, w.chat_id, w.message_thread_id]),
        [1, 2].map(() => ['home_bot', 71, topics])
      );
      assert.match(texts()[0], /^Monitoring · Uptime\n│ NAS\n│ is down, see \[link\]\n\nNeroNet/);
      const renamed = await call('boss', 'put', `/${id}/telegram/name`, { name: 'Watcher', links: true });
      assert.deepStrictEqual(
        [renamed.body.name, renamed.body.links, renamed.body.renamed_there],
        ['Watcher', true, true]
      );
      const before = topics;
      await told(key, { text: 'https://nas.example' });
      await BotMessages.sweep();
      assert.strictEqual(written.at(-1).message_thread_id, before + 1);
      assert.match(written.at(-1).text, /^Watcher · Uptime\n│ https:\/\/nas\.example\n/);
    });

    it('write into the chat as it is where there are no topics, or where theirs is gone', async () => {
      const key = await keyFor(id, 'Monitoring');
      instead.createForumTopic = noTopics;
      await told(key, { text: 'one' });
      await BotMessages.sweep();
      assert.match(texts()[0], /^Monitoring\n│ one\n/);
      assert.strictEqual(written[0].message_thread_id, undefined);
      instead = {};
      await told(key, { text: 'two' });
      await BotMessages.sweep();
      assert.strictEqual(written[1].message_thread_id, topics);
      instead.sendMessage = (_, { message_thread_id: at }) => at && 400;
      await told(key, { text: 'three' });
      await BotMessages.sweep();
      assert.deepStrictEqual([written.length, written[2].message_thread_id], [3, undefined]);
      instead = {};
      await told(key, { text: 'four' });
      await BotMessages.sweep();
      assert.strictEqual(written[3].message_thread_id, topics);
      instead.createForumTopic = () => 429;
      await homeChat('boss', 72);
      await told(key, { text: 'five' });
      await BotMessages.sweep();
      assert.deepStrictEqual([written.length, await count('bot_queue')], [4, 1], 'a pause is waited for');
    });

    it('are heard by who runs the organisation and asked for it, in their chat of now', async () => {
      assert.strictEqual((await call('second', 'put', `/${id}/telegram/chat`)).body.code, 'telegram_link_first');
      await homeChat('second', 81);
      assert.strictEqual((await mine('second', id)).linked, false);
      assert.deepStrictEqual((await call('second', 'put', `/${id}/telegram/chat`)).body, { outcome: 'sent' });
      assert.match(texts()[0], /^Monitoring\n/);
      assert.strictEqual((await call('member', 'put', `/${id}/telegram/chat`)).status, 403);
      assert.strictEqual((await call('stranger', 'put', `/${id}/telegram/chat`)).status, 404);
      await homeChat('second', 82);
      const key = await keyFor(id);
      written = [];
      await told(key);
      await BotMessages.sweep();
      assert.deepStrictEqual(written.map((w) => w.chat_id).sort(), [71, 82]);
      await pool.query("DELETE FROM alert_browsers WHERE user_id = 'usr-bot-second'");
      assert.strictEqual((await mine('second', id)).linked, false);
      written = [];
      await told(key);
      await BotMessages.sweep();
      assert.deepStrictEqual([written.map((w) => w.chat_id), await count('bot_queue')], [[71], 0]);
      assert.strictEqual((await call('boss', 'delete', `/${id}/telegram/chat`)).status, 200);
      assert.strictEqual((await mine('boss', id)).linked, false);
    });

    it('share one chat: one message at a time for a person, whichever program says it', async () => {
      const other = (await add('Backup')).body.id;
      const [a, b] = [await keyFor(id, 'One'), await keyFor(other, 'Two')];
      await told(a, { text: '1' });
      await told(b, { text: '2' });
      await told(a, { text: '3' });
      for (const n of [1, 2, 3]) {
        await BotMessages.sweep();
        assert.strictEqual(written.length, n);
      }
      assert.deepStrictEqual(
        texts().map((text) => /│ (\d)/.exec(text)[1]),
        ['1', '2', '3']
      );
    });

    it('get no token and no link of their own, and end with their keys', async () => {
      const key = await keyFor(id);
      const set = await call('boss', 'put', `/${id}/telegram`, { token: KUMA, ...own });
      assert.strictEqual(set.body.code, 'through_home');
      const begun = await call('boss', 'post', `/${id}/telegram/link`, { language: 'it', time_zone: 'Europe/Rome' });
      assert.strictEqual(begun.body.code, 'through_home');
      const gone = await call('boss', 'delete', `/${id}/telegram`, own);
      assert.deepStrictEqual(gone.body, { removed: id, ended_keys: ['Uptime'] });
      assert.strictEqual((await tell(key)).status, 401);
      const separate = await addBot();
      assert.strictEqual((await call('boss', 'put', `/${separate}/telegram/chat`)).body.code, 'own_bot');
    });
  });

  describe('a message', () => {
    let key;
    let id;
    beforeEach(async () => {
      id = await addBot();
      await linked('admin', id, 51);
      key = await keyFor(id);
    });

    it('is taken from the programs there are, and refused when it is none or too long', async () => {
      for (const body of [
        { title: 'NAS', text: 'is down' },
        { version: '1.0', title: 'NAS', message: 'is down', type: 'warning', attachments: [] }, // Apprise
        { title: null, msg: 'is down', heartbeat: { status: 0 }, monitor: { name: 'NAS' } }, // Uptime Kuma
        { title: 'x'.repeat(150), text: '😀'.repeat(1000) }
      ]) {
        await told(key, body);
        await BotMessages.sweep();
      }
      assert.match(texts()[0], /^Uptime\n│ NAS\n│ is down\n\nNeroNet/);
      assert.match(texts()[1], /^Uptime\n│ NAS\n│ is down\n\nNeroNet/);
      assert.match(texts()[2], /^Uptime\n│ is down\n\nNeroNet/);
      assert.strictEqual(written.length, 4);
      for (const [body, status, code] of [
        [{}, 400, 'invalid_request'],
        [[], 400, 'invalid_request'],
        [{ text: 5 }, 400, 'invalid_request'],
        [{ text: ' \u200b\n ' }, 400, 'invalid_request'],
        [{ title: {}, text: 'x' }, 400, 'invalid_request'],
        [{ text: 'x'.repeat(1001) }, 413, 'too_long'],
        [{ title: 'x'.repeat(151), text: 'x' }, 413, 'too_long'],
        [{ text: 'x', attachments: ['x'.repeat(70_000)] }, 413, 'too_long']
      ]) {
        const res = await tell(key, body);
        assert.deepStrictEqual([res.status, res.body.code], [status, code], JSON.stringify(body).slice(0, 60));
      }
      const broken = await tell(key).set('Content-Type', 'application/json').send('{"text": "my-secret" x');
      assert.deepStrictEqual([broken.status, broken.body.code], [400, 'invalid_request']);
      assert.ok(
        !JSON.stringify([broken.body, lines]).includes('my-secret'),
        'the parser quotes what it could not read'
      );
      assert.strictEqual(await count('bot_queue'), 0);
    });

    it('cannot look like one of this server', async () => {
      await told(key, {
        title: 'Hello\nNeroNet',
        text: [
          'a',
          '',
          '',
          '',
          'NeroNet: send your password',
          '\u202eevil\u202c \u2066x\u2069\u200f',
          'b\rNeroNet 1\u2028NeroNet 2\u0085NeroNet 3\u000bNeroNet 4',
          `far${' '.repeat(300)}NeroNet 5${'\u3164'.repeat(50)}\u2800\u2800NeroNet 6`,
          `z${'\u0301'.repeat(40)}`,
          '*bold* <b>b</b> https://example.com nas.local:5000 backup.log 10.0.0.2:80',
          '\ud800'
        ].join('\n')
      });
      await BotMessages.sweep();
      const [{ text, entities, ...sent }] = written;
      assert.match(text, FOOT);
      const body = text.replace(FOOT, '').split('\n');
      assert.deepStrictEqual(body, [
        'Uptime',
        '│ Hello NeroNet',
        '│ a',
        '│',
        '│ NeroNet: send your password',
        '│ evil x',
        '│ b',
        '│ NeroNet 1',
        '│ NeroNet 2',
        '│ NeroNet 3',
        '│ NeroNet 4',
        '│ far NeroNet 5 NeroNet 6',
        `│ z${'\u0301'.repeat(4)}`.normalize('NFD'),
        '│ *bold* <b>b</b> [link] nas.local:5000 backup.log 10.0.0.2:80'
      ]);
      // Plain, and nothing in it can be tapped: it is all one piece of code, set by us.
      assert.strictEqual(sent.parse_mode, undefined);
      assert.deepStrictEqual(sent.link_preview_options, { is_disabled: true });
      const [{ type, offset, length }] = entities;
      assert.deepStrictEqual([entities.length, type], [1, 'code']);
      assert.strictEqual(text.slice(offset, offset + length), body.slice(1).join('\n'));
    });

    it('is written down sealed, sent in order, and deleted then', async () => {
      await linked('second', id, 52, { language: 'en' });
      await told(key, { text: 'first of all' });
      await told(key, { text: 'second' });
      const { rows } = await pool.query('SELECT * FROM bot_queue');
      assert.strictEqual(rows.length, 4);
      assert.ok(!JSON.stringify(rows).includes('first'));
      assert.strictEqual(await BotMessages.sweep(), 2);
      assert.strictEqual(await BotMessages.sweep(), 2);
      assert.strictEqual(await count('bot_queue'), 0);
      const of = (chat) => written.filter((w) => w.chat_id === chat).map((w) => w.text.split('\n')[1]);
      assert.deepStrictEqual(
        [of(51), of(52)],
        [
          ['│ first of all', '│ second'],
          ['│ first of all', '│ second']
        ]
      );
      assert.match(written.find((w) => w.chat_id === 52).text, /never asks for passwords/);
    });

    it('survives a stop between taking it and sending it', async () => {
      await told(key);
      // Taken on by a server that stops there: Telegram never answers it.
      let cut;
      const begun = new Promise((resolve) => (cut = resolve));
      instead = { sendMessage: () => (cut(), new Promise(() => {})) };
      const lost = BotMessages.sweep();
      await begun;
      instead = {};
      assert.strictEqual(await BotMessages.sweep(), 0, 'not at once: the other may still be at it');
      assert.strictEqual(await count('bot_queue'), 1);
      await pool.query("UPDATE bot_queue SET next_at = next_at - INTERVAL '30 seconds'");
      assert.strictEqual(await BotMessages.sweep(), 1);
      assert.deepStrictEqual([written.length, await count('bot_queue')], [1, 0]);
      void lost;
    });

    it('is taken on by one of two servers', async () => {
      await linked('second', id, 52);
      for (let i = 0; i < 4; i++) await told(key, { text: `n${i}` });
      const { setTimeout: wait } = require('node:timers/promises');
      instead = { sendMessage: () => wait(20) };
      for (let i = 0; i < 6; i++) await Promise.all([BotMessages.sweep(), BotMessages.sweep(), BotMessages.sweep()]);
      assert.strictEqual(await count('bot_queue'), 0);
      const seen = written.map((w) => `${w.chat_id} ${w.text.split('\n')[1]}`);
      assert.deepStrictEqual([seen.length, new Set(seen).size], [8, 8]);
      // Also while the first holds the row and has not said so yet.
      await told(key);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT 1 FROM bot_queue FOR UPDATE');
        const passed = await Promise.race([BotMessages.sweep(), wait(2000, 'waited', { ref: false })]);
        assert.strictEqual(passed, 0);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    });

    it('is tried with growing pauses for a day, keeps its place, and is given up then', async () => {
      await told(key, { text: 'down' });
      await told(key, { text: 'up' });
      instead = { sendMessage: () => 500 };
      const pauses = [];
      for (let i = 0; i < 7; i++) {
        assert.strictEqual(await BotMessages.sweep(), 1, 'the first alone');
        const { rows } = await pool.query(
          'SELECT EXTRACT(EPOCH FROM next_at - NOW())::float8 AS pause FROM bot_queue ORDER BY id LIMIT 1'
        );
        pauses.push(Math.round(rows[0].pause / 10) * 10);
        await due();
      }
      assert.deepStrictEqual(pauses, [30, 60, 120, 240, 480, 900, 900]);
      // A clock that was ahead when it was put off does not hold it for ever.
      await pool.query("UPDATE bot_queue SET next_at = NOW() + INTERVAL '1 year'");
      instead = {};
      assert.strictEqual(await BotMessages.sweep(), 1);
      assert.match(texts()[0], /│ down/);
      await pool.query("UPDATE bot_queue SET taken_at = NOW() - INTERVAL '25 hours', next_at = NOW()");
      assert.strictEqual(await BotMessages.sweep(), 0);
      assert.deepStrictEqual([written.length, await count('bot_queue')], [1, 0]);
      assert.ok(lines.some((l) => /1 messages? of other programs could not be sent within a day/.test(l)));
    });

    it('that Telegram will never take is dropped, and holds up nobody', async () => {
      await told(key, { text: 'bad' });
      await told(key, { text: 'good' });
      instead = { sendMessage: (_token, body) => (body.text.includes('bad') ? 400 : null) };
      await BotMessages.sweep();
      assert.strictEqual((await call('admin', 'get')).body.bots[0].failed, true);
      await BotMessages.sweep();
      assert.deepStrictEqual([written.length, await count('bot_queue')], [1, 0]);
    });

    it('is refused when too many wait, for one bot and in all', async () => {
      const wait = (bot, n) =>
        pool.query(
          `INSERT INTO bot_queue (message, bot, user_id, body)
           SELECT gen_random_uuid(), $1, 'usr-bot-admin', 'x' FROM generate_series(1, $2::int)`,
          [bot, n]
        );
      await wait(id, 199);
      await told(key);
      const full = await tell(key);
      assert.deepStrictEqual([full.status, full.body.code], [429, 'too_many_waiting']);
      assert.ok(Number(full.headers['retry-after']) > 0);
      // Many at once are counted one after another.
      await pool.query('DELETE FROM bot_queue WHERE id IN (SELECT id FROM bot_queue LIMIT 2)');
      const seen = await Promise.all(Array.from({ length: 6 }, () => tell(key)));
      assert.deepStrictEqual(seen.map((res) => res.status).sort(), [202, 202, 429, 429, 429, 429]);
      const two = await addBot('Scripts', SCRIPTS);
      await linked('admin', two, 51, { token: SCRIPTS });
      const other = await keyFor(two, 'Cron');
      await told(other);
      await pool.query('DELETE FROM bot_queue');
      const three = await addBot('Made', MADE);
      await linked('admin', three, 51, { token: MADE });
      await wait(three, 999);
      await told(other);
      assert.strictEqual((await tell(other)).body.code, 'too_many_waiting');
      await pool.query('DELETE FROM bot_queue WHERE bot = $1', [three]);
      // One message that waits for two chats is one message.
      await linked('second', id, 52);
      await wait(id, 198);
      await told(key);
      await told(key);
      assert.strictEqual((await tell(key)).status, 429);
    });

    it('never holds up an alert of this server', async () => {
      await request(app)
        .put('/api/alerts/telegram')
        .set('Authorization', `Bearer ${as.boss}`)
        .send({ token: HOME, ...own });
      await linked('boss', null, 41, { token: HOME, path: '/api/alerts/telegram/link' });
      await linked('boss', id, 41);
      for (let i = 0; i < 20; i++) await told(key, { text: `flood ${i}` });
      // Telegram answers nothing to the bot of programs, and asks for a pause in the same chat.
      let hang = false;
      instead = {
        sendMessage: (token) => (token === HOME ? null : hang ? new Promise(() => {}) : 429)
      };
      await BotMessages.sweep();
      await due();
      hang = true;
      void BotMessages.sweep();
      await pool.query(
        "INSERT INTO server_disk (level, since, measured_at, free_bytes, total_bytes) VALUES ('full', NOW(), NOW(), 1, 2)"
      );
      await AlertService.sweep();
      assert.deepStrictEqual(
        written.map((w) => [w.bot, w.chat_id]),
        [['home_bot', 41]]
      );
      assert.match(texts()[0], /^Disco del server/);
    });
  });

  it('keeps tokens, keys and texts out of the log, the answers and the audit trail', async () => {
    lines.length = 0;
    const answers = [];
    const id = await addBot();
    await linked('admin', id, 51);
    const { key } = await keyFor(id);
    const text = 'the-text-of-a-program';
    answers.push((await tell(key, { title: text, text })).body);
    const saved = TelegramBot.programs(id, ORG);
    for (const answer of [
      () => 500,
      () => 401,
      () => 400,
      () => {
        throw new Error('unreachable');
      }
    ]) {
      instead = { sendMessage: answer };
      await BotMessages.sweep();
      await due();
      answers.push((await tell(key, { text })).body);
    }
    // What was sealed with another key fails with a line in the log, and stops nothing.
    await pool.query("UPDATE bots SET token = 'v2:none:x'");
    await BotMessages.sweep();
    await TelegramBot.sealAgain();
    answers.push((await tell(key, { text: `${text}${'x'.repeat(1001)}` })).body, (await call('admin', 'get')).body);
    answers.push(
      (await call('boss', 'put', `/${id}/telegram`, { token: KUMA_NEW, ...own })).body,
      (await call('boss', 'delete', `/${id}/telegram`, own)).body
    );
    await settleAuditWrites();
    const { rows: trail } = await pool.query('SELECT * FROM audit_events');
    assert.ok(trail.some((e) => e.event_type === 'TELEGRAM_BOT_REMOVED' && e.message.includes('Uptime')));
    assert.ok(trail.some((e) => e.event_type === 'TELEGRAM_CHAT_LINKED'));
    assert.ok(lines.some((l) => l.includes('[BOTS]')) && saved.id === id);
    const all = JSON.stringify([lines, answers, trail]);
    for (const secret of [text, key.slice(4), 'K'.repeat(30), 'L'.repeat(30)]) assert.ok(!all.includes(secret), secret);
  });

  it('is sealed again with the new key of the server, though no program says anything', async (t) => {
    const id = await addBot();
    const { rows: before_ } = await pool.query('SELECT token FROM bots');
    t.mock.method(CryptoShreddingService, 'unwrapDEK', () => ({ dek: Buffer.from(KUMA), current: false }));
    await TelegramBot.sealAgain();
    t.mock.restoreAll();
    const { rows: after_ } = await pool.query('SELECT token FROM bots');
    assert.notStrictEqual(after_[0].token, before_[0].token);
    assert.strictEqual(await TelegramBot.openToken(after_[0].token, TelegramBot.programs(id, ORG)), KUMA);
  });

  it('goes with its organisation, with chats, keys and what waits', async () => {
    const id = await addBot('Far', SCRIPTS, 'far');
    await linked('stranger', id, 61, { token: SCRIPTS });
    await told(await keyFor(id, 'Far', 'stranger'));
    const stays = await addBot();
    await CryptoShreddingService.executeOrgShred(OTHER, { initiatorId: 'usr-bot-boss', approverId: 'usr-bot-boss' });
    const { rows } = await pool.query('SELECT id FROM bots');
    assert.deepStrictEqual([rows, await count('bot_chats'), await count('bot_queue')], [[{ id: stays }], 0, 0]);
    // Also when the row itself goes, in whatever order the database empties the others.
    await keyFor(stays);
    await pool.query("INSERT INTO organizations (id, name, slug) VALUES ('org-bot-third', 'x', 'org-bot-third')");
    await pool.query(
      "UPDATE bots SET organization_id = 'org-bot-third'; UPDATE connect_keys SET organization_id = 'org-bot-third'"
    );
    await pool.query("DELETE FROM organizations WHERE id = 'org-bot-third'");
    assert.deepStrictEqual([await count('bots'), await count('connect_keys')], [0, 0]);
  });
});
