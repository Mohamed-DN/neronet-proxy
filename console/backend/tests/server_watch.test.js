// The device elsewhere that tells when this server does not answer (ADR 0085): what it gets, what it never gets, who may
// choose it, and what the administrators hear when the server is back.
const { describe, it, before, after, afterEach, beforeEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const request = require('supertest');
const REGISTRATION_TOKEN = crypto.randomBytes(24).toString('hex');
process.env.SOVEREIGN_REGISTRATION_TOKEN = REGISTRATION_TOKEN;
const { setupTestDatabase } = require('./helpers/db');
const { nodeKey, register } = require('./helpers/nodeEnrolment');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { makeAccountsLongStanding, OWN_PASSWORD, OWN_PASSWORD_HASH } = require('./helpers/longStanding');
const { settleAuditWrites } = require('../utils/audit');
const { closeValkey } = require('../db/valkey');
const { createApp } = require('../server');
const AlertService = require('../services/AlertService');
const ServerStops = require('../services/ServerStops');
const ServerWatch = require('../services/ServerWatch');
const TelegramBot = require('../services/TelegramBot');
const logger = require('../utils/logger');

const ORG = 'org-wtc';

/** A browser, with what it takes to read a message as it would. */
function newBrowser(name) {
  const ecdh = crypto.createECDH('prime256v1');
  const auth = crypto.randomBytes(16);
  const p256dh = ecdh.generateKeys();
  const read = (body) => {
    const [salt, theirs, text] = [body.subarray(0, 16), body.subarray(21, 86), body.subarray(86)];
    const hkdf = (key, by, info, n) => Buffer.from(crypto.hkdfSync('sha256', key, by, info, n));
    const info = Buffer.concat([Buffer.from('WebPush: info\0'), p256dh, theirs]);
    const shared = hkdf(ecdh.computeSecret(theirs), auth, info, 32);
    const open = crypto.createDecipheriv(
      'aes-128-gcm',
      hkdf(shared, salt, 'Content-Encoding: aes128gcm\0', 16),
      hkdf(shared, salt, 'Content-Encoding: nonce\0', 12)
    );
    open.setAuthTag(text.subarray(-16));
    const plain = Buffer.concat([open.update(text.subarray(0, -16)), open.final()]);
    return JSON.parse(plain.subarray(0, plain.lastIndexOf(2)).toString());
  };
  const endpoint = `https://updates.push.services.mozilla.com/wpush/v2/${name}`;
  return {
    subscription: { endpoint, keys: { p256dh: p256dh.toString('base64url'), auth: auth.toString('base64url') } },
    read
  };
}

describe('the watch', () => {
  let db;
  let pool;
  let app;
  let outside;
  let other;
  let heard;
  const as = {};

  const call = (who, method, path = '', body) =>
    request(app)[method](`/api/server-watch${path}`).set('Authorization', `Bearer ${as[who]}`).send(body);
  const choose = (who = 'boss', node = outside, more = {}) =>
    call(who, 'put', '', { node_id: node.id, current_password: OWN_PASSWORD, ...more });
  const turnOn = async (who, name = who) => {
    const browser = newBrowser(name);
    const res = await request(app)
      .put('/api/alerts/browser')
      .set('Authorization', `Bearer ${as[who]}`)
      .send({ subscription: browser.subscription, label: 'Firefox', language: 'it' });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return { ...browser, id: res.body.id };
  };
  const enrol = async (name, capabilities) => {
    const res = await register(
      app,
      {
        public_key_hex: nodeKey(),
        role: 'CLIENT_ORIGIN',
        capability: { country_code: 'IT', transports: ['udp'], capabilities }
      },
      { token: REGISTRATION_TOKEN }
    );
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const id = res.body.assigned_node_id;
    await pool.query(
      `UPDATE nodes SET name = $2, organization_id = $3, admission_hold = NULL, is_quarantined = FALSE,
              last_heartbeat = NOW() WHERE id = $1`,
      [id, name, ORG]
    );
    return { id, auth: { Authorization: `Bearer ${res.body.credential}` } };
  };
  const beat = async (node, report = {}) => {
    const res = await request(app)
      .post('/v4/control/heartbeat')
      .set(node.auth)
      .send({ node_id: node.id, ...(report && { server_watch: report }) });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(res.headers['x-nero-control'], '1');
    return res.body.server_watch;
  };
  const told = async (settled) => {
    heard = [];
    await AlertService.sweep({ settled });
    return heard.map(([name, message]) => [name, message.kind]).sort();
  };

  before(async () => {
    db = await setupTestDatabase('server_watch');
    ({ pool } = db);
    await pool.query("INSERT INTO organizations (id, name, slug) VALUES ($1, 'Watch', 'watch')", [ORG]);
    for (const [name, role, orgRole] of [
      ['boss', 'super-admin', 'owner'],
      ['second', 'super-admin', 'admin'],
      ['owner', 'user', 'owner']
    ]) {
      const id = `usr-wtc-${name}`;
      await pool.query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $2, $1, $3, $4, $5)`,
        [id, `wtc-${name}`, OWN_PASSWORD_HASH, role, ORG]
      );
      await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
        `mem-${id}`,
        id,
        ORG,
        orgRole
      ]);
      as[name] = await issueConsoleTestToken({ sub: id, id, username: `wtc-${name}`, role, organization_id: ORG });
    }
    await makeAccountsLongStanding(pool);
    app = createApp();
    outside = await enrol('Oracle', ['derp-v2', ServerWatch.CAPABILITY]);
    other = await enrol('NAS', ['derp-v2', ServerWatch.CAPABILITY]);
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM server_watch');
    await pool.query('DELETE FROM server_stops');
    await pool.query('DELETE FROM alerts_told');
    await pool.query('DELETE FROM alert_browsers');
    await pool.query("UPDATE nodes SET last_heartbeat = NOW(), is_quarantined = FALSE WHERE name IN ('Oracle', 'NAS')");
    await ServerStops.look();
    heard = [];
    AlertService.setRetries([0]);
    AlertService.setPush(async (subscription, message, _identity, options) => {
      heard.push([subscription.endpoint.split('/').pop(), message, options]);
      return 'sent';
    });
  });

  after(async () => {
    AlertService.setPush(null);
    AlertService.setRetries(null);
    await settleAuditWrites();
    await db.cleanup();
    await closeValkey();
  });

  it('is off until an administrator of the platform picks a device, with their password', async () => {
    assert.strictEqual(await beat(outside), undefined);
    assert.strictEqual((await call('owner', 'get')).status, 403);
    assert.strictEqual((await choose('owner')).status, 403);
    assert.strictEqual((await choose('boss', outside, { current_password: 'x' })).body.code, 'own_password_wrong');
    assert.strictEqual((await choose('boss', { id: 'nobody' })).body.code, 'cannot_watch');
    assert.strictEqual((await choose('boss', { id: 7 })).body.code, 'invalid_request');
    const shown = (await call('boss', 'get')).body;
    assert.deepStrictEqual(
      [shown.watch, shown.devices.map((d) => d.name), shown.anybody_hears],
      [null, ['NAS', 'Oracle'], false]
    );

    // The gateway on the server's own machine goes dark together with it.
    const from = (node, ip, own) =>
      request(app)
        .post('/v4/control/heartbeat')
        .set(node.auth)
        .set('X-Forwarded-For', ip)
        .send({ node_id: node.id, endpoints: [{ ip_address: own, port: 51830 }] });
    const listed = async () => (await call('boss', 'get')).body.devices.map((d) => d.name);
    assert.strictEqual((await from(other, '10.89.0.7', '10.89.0.7')).status, 200);
    assert.deepStrictEqual(await listed(), ['Oracle', 'NAS'], 'last, with a warning');
    assert.strictEqual((await choose('boss', other)).body.code, 'watch_beside_server');
    // Or it is far away and only has a container bridge with the address that this server sees of everybody.
    const told = (await choose('boss', other, { current_password: OWN_PASSWORD, anyway: true })).body.watch;
    assert.deepStrictEqual([told.name, told.beside_server], ['NAS', false], 'the person has answered that');
    assert.strictEqual((await call('boss', 'delete', '', { current_password: OWN_PASSWORD })).status, 200);
    // The same address in somebody else's network, seen through a proxy, says nothing.
    await from(other, '203.0.113.9', '10.89.0.7');
    assert.deepStrictEqual(await listed(), ['NAS', 'Oracle']);

    const chosen = await choose();
    assert.strictEqual(chosen.status, 200, JSON.stringify(chosen.body));
    assert.deepStrictEqual([chosen.body.watch.name, chosen.body.watch.state], ['Oracle', 'preparing']);
    const waited = "UPDATE server_watch SET chosen_at = chosen_at - INTERVAL '6 minutes', heard_at = NOW()";
    const { rows: was } = await pool.query('SELECT chosen_at, heard_at FROM server_watch');
    await pool.query(waited);
    assert.strictEqual((await call('boss', 'get')).body.watch.state, 'stuck');
    await pool.query('UPDATE server_watch SET chosen_at = $1, heard_at = $2', [was[0].chosen_at, was[0].heard_at]);
    assert.strictEqual(await beat(other), undefined, 'the other device is no watch');
    assert.strictEqual(await beat(outside, null), undefined, 'one that says nothing gets nothing');
    const order = await beat(outside);
    assert.deepStrictEqual(order.messages, [], 'nobody has turned alerts on');
    await beat(outside, { version: order.version, ready: true });
    assert.strictEqual((await call('boss', 'get')).body.watch.state, 'ready');
    await pool.query("UPDATE server_watch SET heard_at = NOW() - INTERVAL '3 minutes'");
    assert.strictEqual((await call('boss', 'get')).body.watch.state, 'silent');

    assert.strictEqual((await call('second', 'delete')).body.code, 'own_password_needed');
    assert.strictEqual((await call('second', 'delete', '', { current_password: OWN_PASSWORD })).body.watch, null);
    assert.strictEqual(await beat(outside), undefined);
    await settleAuditWrites();
    const { rows } = await pool.query(
      "SELECT event_type FROM audit_events WHERE event_type LIKE 'SERVER_WATCH%' ORDER BY sequence_num"
    );
    assert.deepStrictEqual(
      rows.map((r) => r.event_type),
      ['REJECTED', 'CHOSEN', 'OFF', 'CHOSEN', 'OFF'].map((what) => `SERVER_WATCH_${what}`)
    );
  });

  it('gets sealed messages for the browsers of the platform, and no key', async () => {
    const boss = await turnOn('boss');
    const second = await turnOn('second');
    await turnOn('owner');
    await choose();
    const order = await beat(outside);
    assert.deepStrictEqual(
      order.messages.map((m) => m.address).sort(),
      [boss, second].map((b) => b.subscription.endpoint).sort(),
      'only who runs the platform'
    );
    const mine = order.messages.find((m) => m.address === boss.subscription.endpoint);
    assert.deepStrictEqual(Object.keys(mine).sort(), ['address', 'body', 'key', 'token', 'topic', 'ttl']);
    assert.deepStrictEqual(boss.read(Buffer.from(mine.body, 'base64url')), {
      kind: 'server-silent',
      count: 1,
      language: 'it'
    });
    const claims = JSON.parse(Buffer.from(mine.token.split('.')[1], 'base64url'));
    assert.strictEqual(claims.aud, 'https://updates.push.services.mozilla.com');
    assert.ok(Math.abs(claims.exp - Date.now() / 1000 - 7200) < 60, 'signed for two hours');
    const all = JSON.stringify(order);
    const { privateKey } = await AlertService.openIdentity();
    for (const secret of [privateKey, boss.subscription.keys.auth, boss.subscription.keys.p256dh, 'wtc-boss', ORG]) {
      assert.ok(!all.includes(secret), 'something the watch has no need of');
    }

    // Once: the same version is not sent again. A browser that is gone makes a new one.
    assert.deepStrictEqual(Object.keys(await beat(outside, { version: order.version, ready: true })), ['version']);
    await request(app).delete(`/api/alerts/browser/${second.id}`).set('Authorization', `Bearer ${as.second}`);
    const next = await beat(outside, { version: order.version, ready: true });
    assert.notStrictEqual(next.version, order.version);
    assert.strictEqual(next.messages.length, 1);
    // And a person who no longer runs the platform.
    await pool.query("UPDATE users SET role = 'admin' WHERE id = 'usr-wtc-boss'");
    try {
      assert.deepStrictEqual((await beat(outside, { version: next.version })).messages, []);
    } finally {
      await pool.query("UPDATE users SET role = 'super-admin' WHERE id = 'usr-wtc-boss'");
    }
  });

  it('renews them in time', async (t) => {
    await turnOn('boss');
    await choose();
    const { version } = await beat(outside);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 15 * 60_000 });
    assert.notStrictEqual(
      (await ServerWatch.answer({ id: outside.id, organization_id: ORG }, { version })).messages,
      undefined
    );
  });

  it('keeps its heartbeat and what it holds when no message can be made', async () => {
    await turnOn('boss');
    await choose();
    const { version } = await beat(outside);
    const { rows } = await pool.query('SELECT private_key FROM push_identity');
    await pool.query("UPDATE push_identity SET private_key = 'broken'");
    try {
      assert.deepStrictEqual(await beat(outside, { version: 'before', ready: true }), { version: 'before' });
      assert.strictEqual(await beat(outside), undefined);
    } finally {
      await pool.query('UPDATE push_identity SET private_key = $1', [rows[0].private_key]);
    }
    assert.strictEqual((await beat(outside, { version: 'before', ready: true })).version, version);
  });

  it('is no watch any more when it is blocked, held, removed or in other hands', async () => {
    for (const change of [
      'is_quarantined = TRUE',
      "admission_hold = 'pending_approval'",
      "person_user_id = 'usr-wtc-owner'",
      'organization_id = NULL'
    ]) {
      await choose();
      assert.ok(await beat(outside), change);
      await pool.query(`UPDATE nodes SET ${change} WHERE id = $1`, [outside.id]);
      assert.strictEqual((await call('boss', 'get')).body.watch.state, 'ended', change);
      await pool.query(
        `UPDATE nodes SET is_quarantined = FALSE, admission_hold = NULL, person_user_id = NULL, organization_id = $2 WHERE id = $1`,
        [outside.id, ORG]
      );
      assert.strictEqual(await beat(outside), undefined, change);
      assert.deepStrictEqual(await ServerWatch.brief(), { ended: true });
    }
    const gone = await enrol('Gone', [ServerWatch.CAPABILITY]);
    await choose('boss', gone);
    await pool.query('DELETE FROM nodes WHERE id = $1', [gone.id]);
    const { watch } = (await call('boss', 'get')).body;
    assert.deepStrictEqual([watch.name, watch.state], ['Gone', 'ended']);
  });

  it('ends when its network is hidden, and is named to nobody then', async () => {
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, subnet_cidr) VALUES ('cmp-wtc-away', $1, 'Away', 'away', '10.9.0.0/24')`,
      [ORG]
    );
    await pool.query("UPDATE nodes SET compartment_id = 'cmp-wtc-away' WHERE id = $1", [outside.id]);
    try {
      await choose();
      assert.ok(await beat(outside));
      await pool.query("UPDATE compartments SET is_hidden = TRUE WHERE id = 'cmp-wtc-away'");
      assert.strictEqual(await beat(outside), undefined);
      const { watch } = (await call('boss', 'get')).body;
      assert.deepStrictEqual([watch.name, watch.state], [null, 'ended']);
      assert.deepStrictEqual(await ServerWatch.brief(), { ended: true });
      await pool.query("UPDATE compartments SET is_hidden = FALSE WHERE id = 'cmp-wtc-away'");
      assert.strictEqual(await beat(outside), undefined, 'seen again, it has to be chosen again');
    } finally {
      await pool.query('UPDATE nodes SET compartment_id = NULL WHERE id = $1', [outside.id]);
    }
  });

  it('is asked to say again what could not be written down', async (t) => {
    await turnOn('boss');
    await choose();
    await beat(outside);
    await pool.query("UPDATE server_watch SET heard_at = NOW() - INTERVAL '20 minutes'");
    const broken = t.mock.method(ServerStops, 'look', async () => Promise.reject(new Error('no database')));
    const lost = await beat(outside, { told: true });
    assert.deepStrictEqual([lost.told_heard, Boolean(lost.version)], [undefined, true]);
    broken.mock.restore();
    assert.strictEqual((await beat(outside, { told: true })).told_heard, true);
    assert.deepStrictEqual(await told(false), [['boss', 'server-away']]);
  });

  it('marks its answer also when a device asks too often', async () => {
    const res = await request(app).post('/v4/control/no-such-thing').send({});
    assert.strictEqual(res.headers['x-nero-control'], '1');
    const stack = app._router?.stack ?? app.router.stack;
    const at = (name) => stack.findIndex((layer) => layer.handle.name === name);
    assert.ok(at('controlMark') >= 0 && at('controlMark') < at('rateLimitMiddleware'), 'before the limits');
  });

  it('says at once that the server is back after it was off, once', async () => {
    await turnOn('boss');
    await choose();
    await beat(outside, { version: 'x' });
    await pool.query("UPDATE server_watch SET heard_at = NOW() - INTERVAL '30 minutes'");
    await pool.query("UPDATE server_alive SET seen_at = NOW() - INTERVAL '30 minutes'");
    await beat(outside, { version: 'x', told: true });
    assert.deepStrictEqual(await told(false), [['boss', 'server-off']]);
    const [, message, options] = heard[0];
    assert.strictEqual(Math.round((message.to - message.from) / 60_000), 30);
    assert.deepStrictEqual(message.away, undefined, 'not known yet what is back');
    assert.deepStrictEqual(options, { topic: 'server' }, 'takes the place of the message of the watch');
    await beat(outside, { version: 'x' });
    assert.deepStrictEqual(await told(false), []);
    assert.deepStrictEqual(await told(true), []);
  });

  it('says that the server could not be reached when it was on, and from when by its own clock', async () => {
    await turnOn('boss');
    await choose();
    await beat(outside);
    await pool.query("UPDATE server_watch SET heard_at = NOW() - INTERVAL '20 minutes'");
    await beat(outside, { told: true });
    assert.deepStrictEqual(await told(false), [['boss', 'server-away']]);
    const [, message] = heard[0];
    assert.deepStrictEqual(
      [Object.keys(message).sort(), Math.round((message.to - message.from) / 60_000)],
      [['count', 'from', 'kind', 'language', 'to'], 20]
    );
    const { server_stop: shown } = (await request(app).get('/api/storage').set('Authorization', `Bearer ${as.boss}`))
      .body;
    assert.strictEqual(shown.seen_by, 'Oracle');

    // A device that lies about it is believed neither often nor for longer than it was silent.
    await pool.query("UPDATE server_watch SET heard_at = NOW() - INTERVAL '20 minutes'");
    await beat(outside, { told: true });
    await beat(outside, { told: true });
    await pool.query("UPDATE server_stops SET back_at = back_at - INTERVAL '2 hours'");
    await beat(outside, { told: true });
    assert.strictEqual((await pool.query('SELECT 1 FROM server_stops')).rowCount, 1);
    await settleAuditWrites();
    const logged = await pool.query(
      "SELECT 1 FROM audit_events WHERE event_type = 'SERVER_WATCH_TOLD' AND message LIKE 'Oracle%'"
    );
    assert.ok(logged.rowCount <= 3, `it fills the log: ${logged.rowCount}`);
    assert.deepStrictEqual(await told(true), []);
  });

  it('is asked to try it, and reaches the browsers of who asked only', async () => {
    await choose();
    assert.strictEqual((await call('boss', 'post', '/trial')).body.code, 'nobody_to_tell');
    const boss = await turnOn('boss');
    await turnOn('second');
    const asked = await call('boss', 'post', '/trial');
    assert.deepStrictEqual([asked.status, asked.body.watch.trial.waiting], [200, true]);
    assert.strictEqual((await call('boss', 'post', '/trial')).body.code, 'no_trial_now', 'not all the time');
    const { trial } = await beat(outside);
    assert.deepStrictEqual(
      trial.messages.map((m) => m.address),
      [boss.subscription.endpoint]
    );
    assert.strictEqual(boss.read(Buffer.from(trial.messages[0].body, 'base64url')).kind, 'server-trial');
    assert.strictEqual((await beat(outside, { trial: { id: 'another', sent: 9, of: 9 } })).trial.id, trial.id);
    assert.strictEqual((await beat(outside, { trial: { id: trial.id, sent: 1, of: 1 } })).trial, undefined);
    const shown = (await call('boss', 'get')).body.watch.trial;
    assert.deepStrictEqual(shown, { sent: 1, of: 1, waiting: false });
    // What a push service answers the watch never removes a browser.
    assert.strictEqual((await pool.query('SELECT 1 FROM alert_browsers')).rowCount, 2);
  });

  describe('with a bot of its own', () => {
    const TOKEN = `123456789:${'A'.repeat(35)}`;
    const NEW_TOKEN = `123456789:${'B'.repeat(35)}`;
    const SERVERS = `987654321:${'C'.repeat(35)}`;
    let bots;
    let inbox;
    let chats;
    let lines;
    const loud = {};
    const writer = () =>
      pool.query('UPDATE nodes SET node_capabilities = $2 WHERE id = $1', [
        outside.id,
        [ServerWatch.CAPABILITY, TelegramBot.WATCH_CAPABILITY]
      ]);
    const setBot = (token = TOKEN, who = 'boss', password = OWN_PASSWORD) =>
      call(who, 'put', '/telegram', { token, current_password: password });
    const link = async (who, chat) => {
      const { body } = await call(who, 'post', '/telegram/link', { language: 'it', time_zone: 'Europe/Rome' });
      const text = `/start ${new URL(body.url).searchParams.get('start')}`;
      inbox.push({
        update_id: chat,
        message: { chat: { id: chat, type: 'private' }, from: { id: chat, first_name: who }, text }
      });
      await pool.query('UPDATE watch_bot SET reading_until = NULL, next_update = 0');
      assert.strictEqual((await call(who, 'get', '/telegram/link')).body.state, 'came');
      const res = await call(who, 'post', '/telegram/link/confirm');
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      return res.body;
    };

    beforeEach(async () => {
      bots = { [TOKEN]: 'far_bot', [NEW_TOKEN]: 'far_bot', [SERVERS]: 'home_bot' };
      [inbox, chats, lines] = [[], [], []];
      for (const table of ['telegram_bot', 'watch_bot', 'watch_chats', 'telegram_links']) {
        await pool.query(`DELETE FROM ${table}`);
      }
      TelegramBot.setFetch(async (url, options) => {
        const [, token, method] = /bot([^/]+)\/(\w+)$/.exec(url);
        if (!bots[token]) return new Response(JSON.stringify({ ok: false, error_code: 401 }), { status: 401 });
        const say = (result) => new Response(JSON.stringify({ ok: true, result }));
        if (method === 'getMe') return say({ id: Number(token.split(':')[0]), username: bots[token] });
        if (method === 'getWebhookInfo') return say({ url: '' });
        if (method === 'getUpdates') return say(inbox);
        chats.push(JSON.parse(options.body));
        return say({});
      });
      for (const level of ['info', 'warn', 'error', 'debug']) {
        loud[level] = logger[level];
        logger[level] = (...said) => lines.push(said.map(String).join(' '));
      }
      await writer();
      assert.strictEqual((await choose()).status, 200);
    });
    afterEach(async () => {
      TelegramBot.setFetch(null);
      Object.assign(logger, loud);
      for (const table of ['telegram_bot', 'watch_bot', 'watch_chats', 'telegram_links']) {
        await pool.query(`DELETE FROM ${table}`);
      }
    });

    it('is given it apart from being chosen, with a password, and never the one of the server', async () => {
      assert.strictEqual((await setBot(TOKEN, 'owner')).status, 403);
      assert.ok((await setBot(TOKEN, 'boss', 'wrong')).status >= 400);
      assert.strictEqual((await setBot(`5:${'A'.repeat(35)}`)).body.code, 'telegram_token_refused');
      const server = (token) =>
        request(app)
          .put('/api/alerts/telegram')
          .set('Authorization', `Bearer ${as.boss}`)
          .send({ token, current_password: OWN_PASSWORD });
      assert.strictEqual((await server(SERVERS)).status, 200);
      assert.strictEqual((await setBot(SERVERS)).body.code, 'telegram_same_bot');
      const set = await setBot();
      assert.deepStrictEqual(set.body.telegram, {
        username: 'far_bot',
        name: null,
        refused: false,
        in_use: true,
        linked: false,
        doubled: false
      });
      assert.strictEqual((await server(NEW_TOKEN)).body.code, 'telegram_same_bot');
      assert.ok(!JSON.stringify(set.body).includes(TOKEN));

      await pool.query('UPDATE nodes SET node_capabilities = $2 WHERE id = $1', [outside.id, [ServerWatch.CAPABILITY]]);
      assert.strictEqual((await setBot()).body.code, 'watch_cannot_write');
      assert.strictEqual((await call('boss', 'get')).body.watch.can_write, false);
      assert.strictEqual((await beat(outside)).telegram, undefined, 'an older node is not sent the token');
    });

    it('gets the texts for the chats of who runs the platform now', async () => {
      await setBot();
      const { telegram, anybody_hears: heard } = await link('boss', 41);
      assert.deepStrictEqual([telegram.linked, heard], [true, true]);
      await link('second', 42);
      const order = await beat(outside);
      assert.strictEqual(order.telegram.token, TOKEN);
      assert.deepStrictEqual(order.telegram.chats.map((c) => c.chat).sort(), [41, 42]);
      assert.match(
        order.telegram.chats[0].text,
        /^Server non raggiungibile\n.*\n\nNeroNet non chiede mai password in questa chat\.$/s
      );
      assert.strictEqual((await beat(outside, { version: order.version })).telegram, undefined);
      assert.strictEqual(await beat(other), undefined);

      await pool.query("UPDATE users SET role = 'admin' WHERE id = 'usr-wtc-second'");
      try {
        const next = await beat(outside, { version: order.version });
        assert.deepStrictEqual(
          next.telegram.chats.map((c) => c.chat),
          [41]
        );
      } finally {
        await pool.query("UPDATE users SET role = 'super-admin' WHERE id = 'usr-wtc-second'");
        await makeAccountsLongStanding(pool);
      }
      assert.strictEqual((await call('boss', 'delete', '/telegram/chat')).status, 200);
      assert.deepStrictEqual(
        (await beat(outside)).telegram.chats.map((c) => c.chat),
        [42]
      );
      assert.strictEqual((await call('boss', 'delete', '/telegram/chat')).status, 404);
    });

    it('takes no more together than the watch does', async () => {
      await setBot();
      await link('boss', 41);
      await pool.query('DELETE FROM alert_browsers');
      await turnOn('boss');
      await pool.query(
        `INSERT INTO alert_browsers (id, organization_id, user_id, endpoint_hash, subscription, label, language)
         SELECT 'many-' || i, organization_id, user_id, 'many-' || i, subscription, label, language
           FROM alert_browsers, generate_series(1, 25) i`
      );
      const order = await beat(outside);
      assert.strictEqual(order.messages.length + order.telegram.chats.length, 20);
      await pool.query('DELETE FROM alert_browsers');
    });

    it('tries it in the chat of who asks', async () => {
      await pool.query('DELETE FROM alert_browsers');
      await setBot();
      await link('boss', 41);
      await link('second', 42);
      assert.strictEqual((await call('boss', 'post', '/trial')).status, 200);
      const { trial } = await beat(outside);
      assert.deepStrictEqual([trial.messages, trial.telegram.chats.map((c) => c.chat)], [[], [41]]);
      assert.match(trial.telegram.chats[0].text, /^Prova del bot esterno riuscita/);
      // Its token was renewed at Telegram: nobody would be told, and that is said.
      delete bots[TOKEN];
      await pool.query('UPDATE server_watch SET trial_asked_at = NULL');
      assert.strictEqual((await call('boss', 'post', '/trial')).body.code, 'nobody_to_tell');
      const { body } = await call('boss', 'get');
      assert.deepStrictEqual([body.telegram.refused, body.anybody_hears], [true, false]);
      const renewed = await setBot(NEW_TOKEN);
      assert.deepStrictEqual([renewed.body.telegram.linked, renewed.body.anybody_hears], [true, true]);
    });

    it('does not pass on to another device, or to the same one chosen again', async () => {
      await setBot();
      await link('boss', 41);
      await pool.query('UPDATE nodes SET is_quarantined = TRUE WHERE id = $1', [outside.id]);
      assert.strictEqual(await beat(outside).catch(() => undefined), undefined);
      assert.strictEqual((await call('boss', 'get')).body.telegram.in_use, false);
      await pool.query('UPDATE nodes SET is_quarantined = FALSE WHERE id = $1', [outside.id]);
      const again = await choose();
      assert.strictEqual(again.body.telegram, null);
      assert.strictEqual((await beat(outside)).telegram, undefined);
      // The chats waited for a new token of the same bot.
      assert.strictEqual((await setBot(NEW_TOKEN)).body.telegram.linked, true);
      // A release before this one chooses without knowing of the bot.
      await pool.query("UPDATE server_watch SET chosen_at = chosen_at + INTERVAL '1 second'");
      assert.strictEqual((await beat(outside)).telegram, undefined);
      assert.strictEqual((await call('boss', 'delete', '', { current_password: OWN_PASSWORD })).status, 200);
      const { rows } = await pool.query(
        'SELECT (SELECT COUNT(*) FROM watch_bot) + (SELECT COUNT(*) FROM watch_chats) AS n'
      );
      assert.strictEqual(Number(rows[0].n), 0);
    });

    it('has its link apart from the one of the server', async () => {
      await setBot();
      const alerts = (method, where) =>
        request(app)[method](`/api/alerts/telegram${where}`).set('Authorization', `Bearer ${as.boss}`);
      await call('boss', 'post', '/telegram/link', { language: 'en', time_zone: 'UTC' });
      assert.strictEqual((await alerts('get', '/link')).body.state, 'none');
      await alerts('delete', '/link');
      assert.strictEqual((await call('boss', 'get', '/telegram/link')).body.state, 'waiting');
      assert.strictEqual((await call('boss', 'post', '/telegram/link/confirm')).body.code, 'no_telegram_link');
      assert.strictEqual((await call('owner', 'get', '/telegram/link')).status, 403);
    });

    describe('made from the bot of the server', () => {
      const MADE = `7000000033:${'M'.repeat(35)}`;
      const BOSS = 41;
      const alerts = (method, where, body) =>
        request(app)[method](`/api/alerts/telegram${where}`).set('Authorization', `Bearer ${as.boss}`).send(body);
      const rested = () => pool.query('UPDATE telegram_bot SET reading_until = NULL, next_update = 0');
      const make = (name = 'Oracle', password = OWN_PASSWORD) =>
        call('boss', 'post', '/telegram/make', { name, current_password: password });
      const poll = async () => {
        await rested();
        return (await call('boss', 'get', '/telegram/make')).body;
      };
      const confirm = () => call('boss', 'post', '/telegram/make/confirm');
      const tellsOf = (user, bot = 7000000033) => {
        inbox = [
          {
            update_id: 900,
            managed_bot: { user: { id: user }, bot: { id: bot, is_bot: true, username: 'oracle_bot' } }
          }
        ];
      };
      let may;
      let asked;

      beforeEach(async () => {
        await alerts('put', '', { token: SERVERS, current_password: OWN_PASSWORD });
        const { url } = (await alerts('post', '/link', { language: 'it', time_zone: 'Europe/Rome' })).body;
        const text = `/start ${new URL(url).searchParams.get('start')}`;
        inbox = [{ update_id: 1, message: { chat: { id: BOSS, type: 'private' }, from: { id: BOSS }, text } }];
        await rested();
        assert.strictEqual((await alerts('get', '/link')).body.state, 'came');
        assert.strictEqual((await alerts('post', '/link/confirm')).status, 200);
        await rested();
        [inbox, may, asked] = [[], true, []];
        bots[MADE] = 'oracle_bot';
        await pool.query('DELETE FROM telegram_making');
        TelegramBot.setFetch(async (url, options) => {
          const [, token, method] = /bot([^/]+)\/(\w+)$/.exec(url);
          const body = JSON.parse(options.body);
          asked.push([method, body]);
          if (!bots[token]) return new Response(JSON.stringify({ ok: false, error_code: 401 }), { status: 401 });
          const say = (result) => new Response(JSON.stringify({ ok: true, result }));
          if (method === 'getMe') {
            return say({ id: Number(token.split(':')[0]), username: bots[token], can_manage_bots: may });
          }
          if (method === 'getWebhookInfo') return say({ url: '' });
          if (method === 'getUpdates') return say(inbox);
          if (method === 'getManagedBotToken') {
            return may ? say(MADE) : new Response(JSON.stringify({ ok: false, error_code: 500 }), { status: 500 });
          }
          chats.push([bots[token], body.chat_id, body.text]);
          return say({});
        });
      });
      afterEach(() => pool.query("DELETE FROM alert_browsers WHERE way = 'telegram'"));

      it('opens the form in Telegram, and takes the new bot by itself', async () => {
        const { status, body } = await make('Casa di Zoë bot');
        assert.strictEqual(status, 200, JSON.stringify(body));
        assert.match(
          body.url,
          /^https:\/\/t\.me\/newbot\/home_bot\/casadizoe_[0-9a-f]{6}_bot\?name=Casa%20di%20Zo%C3%AB%20bot$/
        );
        const listened = asked.find(([method]) => method === 'getUpdates');
        assert.deepStrictEqual(
          listened[1].allowed_updates,
          ['message', 'managed_bot', 'callback_query'],
          'before the form is open'
        );
        assert.deepStrictEqual(await poll(), { state: 'waiting' });
        assert.strictEqual((await confirm()).body.code, 'telegram_making_over');
        tellsOf(BOSS);
        assert.deepStrictEqual(await poll(), { state: 'came', username: 'oracle_bot' });
        assert.strictEqual((await call('boss', 'get')).body.telegram, null, 'not before the yes');
        assert.strictEqual((await call('second', 'post', '/telegram/make/confirm')).status, 409);
        assert.strictEqual((await confirm()).status, 200);
        const { telegram } = (await call('boss', 'get')).body;
        assert.deepStrictEqual(
          [telegram.username, telegram.name, telegram.in_use, telegram.linked],
          ['oracle_bot', 'Casa di Zoë bot', true, false]
        );
        assert.deepStrictEqual(asked.findLast(([method]) => method === 'getManagedBotToken')[1], {
          user_id: 7000000033
        });
        assert.deepStrictEqual(await poll(), { state: 'none' });
        await settleAuditWrites();
        const { rows: history } = await pool.query('SELECT * FROM audit_events');
        const { rows: kept } = await pool.query('SELECT * FROM watch_bot');
        assert.ok(!JSON.stringify([lines, history, kept]).includes('M'.repeat(35)));
      });

      it('takes none that another account made, and none after the time, for another watch or after a no', async () => {
        await make();
        tellsOf(77);
        assert.deepStrictEqual(await poll(), { state: 'waiting' });
        await pool.query("UPDATE telegram_making SET expires_at = NOW() - INTERVAL '1 second'");
        tellsOf(BOSS);
        assert.deepStrictEqual(await poll(), { state: 'none' });
        await make();
        await call('boss', 'delete', '/telegram/make');
        assert.deepStrictEqual(await poll(), { state: 'none' });
        await make();
        tellsOf(BOSS);
        assert.strictEqual((await poll()).state, 'came');
        await choose();
        assert.strictEqual((await confirm()).body.code, 'telegram_making_over');
        // One that came before somebody asked is none for them.
        tellsOf(BOSS);
        await make();
        inbox = [];
        assert.deepStrictEqual(await poll(), { state: 'waiting' });
        assert.strictEqual((await call('boss', 'get')).body.telegram, null);
      });

      it('takes none for who no longer runs the platform, nor from another bot of the server', async () => {
        await make();
        tellsOf(BOSS);
        assert.strictEqual((await poll()).state, 'came');
        await pool.query("UPDATE users SET role = 'user' WHERE id = 'usr-wtc-boss'");
        try {
          const actor = { id: 'usr-wtc-boss' };
          // Asked of the service: at the route the session would say no first.
          await assert.rejects(TelegramBot.takeMade('org-default', actor, '127.0.0.1'), {
            code: 'administrators_only'
          });
        } finally {
          await pool.query("UPDATE users SET role = 'super-admin' WHERE id = 'usr-wtc-boss'");
          await makeAccountsLongStanding(pool);
        }
        await pool.query('UPDATE telegram_bot SET bot_id = bot_id + 1');
        assert.strictEqual((await confirm()).body.code, 'telegram_making_over');
        assert.strictEqual((await call('boss', 'get')).body.telegram, null);
      });

      it('asks before the new bot takes the place of another', async () => {
        await make();
        tellsOf(BOSS);
        await poll();
        await setBot();
        const asks = await confirm();
        assert.deepStrictEqual([asks.status, asks.body.code], [409, 'telegram_other_bot']);
        assert.deepStrictEqual(asks.body.bots, { now: 'far_bot', next: 'oracle_bot' });
        assert.strictEqual((await call('boss', 'get')).body.telegram.username, 'far_bot');
        assert.strictEqual((await call('boss', 'post', '/telegram/make/confirm', { replace: true })).status, 200);
        assert.strictEqual((await call('boss', 'get')).body.telegram.username, 'oracle_bot');
      });

      it('goes on when Telegram gave no answer in between', async () => {
        await make();
        tellsOf(BOSS);
        await poll();
        may = false;
        assert.deepStrictEqual([(await confirm()).status, (await confirm()).body.code], [502, 'telegram_no_answer']);
        may = true;
        assert.strictEqual((await confirm()).status, 200);
      });

      it('says what is missing before it opens anything', async () => {
        assert.strictEqual((await make('Oracle', 'wrong')).status, 400);
        assert.strictEqual((await make('')).body.code, 'invalid_name');
        may = false;
        assert.strictEqual((await make()).body.code, 'telegram_may_not_make');
        may = true;
        await pool.query("DELETE FROM alert_browsers WHERE way = 'telegram'");
        assert.strictEqual((await make()).body.code, 'telegram_link_first');
        await alerts('delete', '', { current_password: OWN_PASSWORD });
        assert.strictEqual((await make()).body.code, 'no_telegram_bot');
        assert.strictEqual((await pool.query('SELECT 1 FROM telegram_making')).rowCount, 0);
      });

      it('says that there is an alert through the bot of the watch too, never which, and once', async () => {
        await setBot();
        const double = (on) => call('boss', 'put', '/telegram/double', { on });
        assert.strictEqual((await double(true)).body.code, 'telegram_link_first');
        await link('boss', BOSS);
        assert.strictEqual((await double()).status, 400);
        assert.strictEqual((await double(true)).body.telegram.doubled, true);
        const full = () =>
          pool.query(
            `INSERT INTO server_disk (level, since, measured_at, free_bytes, total_bytes) VALUES ('full', NOW(), NOW(), 1, 2)`
          );
        const swept = async () => {
          chats = [];
          await AlertService.sweep();
          return chats.map(([bot]) => bot).sort();
        };
        const over = () => pool.query('DELETE FROM server_disk; DELETE FROM alerts_told');
        AlertService.setPush(async () => 'sent');
        AlertService.setRetries([0]);
        try {
          await over();
          await full();
          assert.deepStrictEqual(await swept(), ['far_bot', 'home_bot']);
          assert.match(chats.find(([bot]) => bot === 'home_bot')[2], /^Disco del server NeroNet quasi pieno/);
          assert.match(chats.find(([bot]) => bot === 'far_bot')[2], /^Nuovo avviso\. Apri NeroNet per i dettagli\.\n/);
          assert.deepStrictEqual(await swept(), []);

          // The first does not get through: it is tried again, the second has said it.
          await over();
          await full();
          delete bots[SERVERS];
          assert.deepStrictEqual(await swept(), ['far_bot']);
          await pool.query("UPDATE alerts_told SET told_at = NOW() - INTERVAL '30 minutes'");
          assert.deepStrictEqual(await swept(), []);
          bots[SERVERS] = 'home_bot';
          await pool.query("UPDATE alerts_told SET told_at = NOW() - INTERVAL '30 minutes'");
          assert.deepStrictEqual(await swept(), ['home_bot']);

          await over();
          await full();
          delete bots[TOKEN];
          assert.deepStrictEqual(await swept(), ['home_bot']);
          assert.strictEqual((await call('boss', 'get')).body.telegram.refused, true);
          bots[TOKEN] = 'far_bot';
          await double(false);
          await over();
          await full();
          assert.deepStrictEqual(await swept(), ['home_bot']);
        } finally {
          await over();
          AlertService.setPush(null);
          AlertService.setRetries(null);
        }
      });
    });

    it('never has its token in the log, the history or the database', async () => {
      await setBot();
      await link('boss', 41);
      await beat(outside);
      TelegramBot.setFetch(async (url) => {
        throw new Error(`${url} did not answer`);
      });
      await call('boss', 'post', '/telegram/link', { language: 'en', time_zone: 'UTC' });
      await pool.query('UPDATE watch_bot SET reading_until = NULL');
      const answers = [
        await call('boss', 'get', '/telegram/link'),
        await call('boss', 'post', '/trial'),
        await setBot(NEW_TOKEN),
        await call('boss', 'delete', '/telegram', { current_password: OWN_PASSWORD })
      ];
      await settleAuditWrites();
      const { rows: history } = await pool.query('SELECT * FROM audit_events');
      const { rows: bot } = await pool.query('SELECT * FROM watch_bot');
      const all = JSON.stringify([lines, answers.map((a) => a.body), history, bot]);
      for (const secret of ['A'.repeat(35), 'B'.repeat(35)]) assert.ok(!all.includes(secret));
      assert.ok(history.some((h) => h.event_type === 'TELEGRAM_BOT_REMOVED'));
    });
  });

  it('is told before the server stops on purpose, and that it runs again', async () => {
    assert.strictEqual(await ServerWatch.stopOnPurpose(), null, 'there is none');
    await choose();
    await beat(outside);
    const waiting = ServerWatch.stopOnPurpose({ waitMs: 5000, everyMs: 20 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const { quiet_seconds: quiet } = await beat(outside);
    assert.ok(quiet > 1780 && quiet <= 1800, quiet);
    assert.strictEqual(await waiting, true);
    assert.strictEqual(await ServerWatch.stopOnPurpose({ waitMs: 50, everyMs: 20 }), false);
    ServerWatch.startSweeper();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.strictEqual((await beat(outside)).quiet_seconds, undefined);
  });

  it('is missed itself when it goes silent', async () => {
    await turnOn('boss');
    await pool.query("UPDATE nodes SET last_heartbeat = NOW() - INTERVAL '15 minutes' WHERE name IN ('Oracle', 'NAS')");
    assert.deepStrictEqual(await told(true), []);
    await choose();
    await pool.query("UPDATE nodes SET last_heartbeat = NOW() - INTERVAL '15 minutes' WHERE name = 'Oracle'");
    assert.deepStrictEqual(await told(true), [['boss', 'silent']]);
  });
});
