// Alerts outside the console (ADR 0056): who is told, once, of what, and what the push service gets to see.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { makeAccountsLongStanding, OWN_PASSWORD, OWN_PASSWORD_HASH } = require('./helpers/longStanding');
const { settleAuditWrites } = require('../utils/audit');
const config = require('../config/env');
const { createApp } = require('../server');
const AlertService = require('../services/AlertService');
const NukeEngine = require('../modules/nuke/NukeEngine');
const ServerDisk = require('../services/ServerDisk');
const ServerStops = require('../services/ServerStops');
const WebPush = require('../services/WebPush');

const ORG = 'org-alr';
const OTHER = 'org-alr-other';
const bytes = (text) => Buffer.from(text, 'base64url');

/** A browser's side of a subscription, at the push service of Firefox. */
function newBrowser(name, host = 'updates.push.services.mozilla.com') {
  const ecdh = crypto.createECDH('prime256v1');
  const keys = { p256dh: ecdh.generateKeys('base64url'), auth: crypto.randomBytes(16).toString('base64url') };
  return { endpoint: `https://${host}/wpush/v2/${name}`, keys };
}

describe('web push', () => {
  it('encrypts as the example of RFC 8291 does', () => {
    const body = WebPush.encrypt(
      'When I grow up, I want to be a watermelon',
      {
        p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
        auth: 'BTBZMqHH6r4Tts7J_aSIgg'
      },
      0,
      { privateKey: bytes('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'), salt: bytes('DGv6ra1nlYgDCS1FRnbzlw') }
    );
    assert.strictEqual(
      body.toString('base64url'),
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN'
    );
  });

  it('writes every private key in full, also one that begins with a zero byte', () => {
    const lengths = new Set(Array.from({ length: 3000 }, () => bytes(WebPush.newIdentity().privateKey).length));
    assert.deepStrictEqual([...lengths], [32]);
  });

  it('signs for one push service only, without naming the server or its owner', () => {
    const identity = WebPush.newIdentity();
    const header = WebPush.authorization('https://web.push.apple.com/abc', identity, 1_800_000_000_000);
    const [, head, claims, signature, key] = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header);
    assert.strictEqual(key, identity.publicKey);
    assert.deepStrictEqual(JSON.parse(bytes(claims)), {
      aud: 'https://web.push.apple.com',
      exp: 1_800_043_200,
      sub: 'https://github.com/Mohamed-DN/neronet-proxy'
    });
    const point = bytes(key);
    const publicKey = crypto.createPublicKey({
      format: 'jwk',
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: point.subarray(1, 33).toString('base64url'),
        y: point.subarray(33).toString('base64url')
      }
    });
    const signed = Buffer.from(`${head}.${claims}`);
    assert.ok(crypto.verify('sha256', signed, { key: publicKey, dsaEncoding: 'ieee-p1363' }, bytes(signature)));
  });

  it('sends every message in the same size, and tells a refusal from a browser that is gone', async () => {
    const browser = newBrowser('x');
    const identity = WebPush.newIdentity();
    const sizes = new Set();
    const answer = async (status, message) => {
      const fetch = async (url, options) => {
        assert.deepStrictEqual([url, options.redirect], [browser.endpoint, 'error']);
        sizes.add(options.body.length);
        return new Response(null, { status });
      };
      return WebPush.send(browser, message, identity, { fetch });
    };
    assert.strictEqual(await answer(201, { kind: 'decoy', count: 1 }), 'sent');
    assert.strictEqual(await answer(410, { kind: 'request', count: 12345 }), 'gone');
    assert.strictEqual(await answer(429, { kind: 'device' }), 'failed');
    const now = new Date();
    const longest = { kind: 'server-off', count: 1, from: now, to: now, away: 12345, language: 'it' };
    assert.strictEqual(await answer(201, longest), 'sent');
    const broken = async () => {
      throw new Error('no network');
    };
    assert.strictEqual(await WebPush.send(browser, {}, identity, { fetch: broken }), 'failed');
    assert.strictEqual(sizes.size, 1);
  });

  it('takes no address but those of the known push services', () => {
    const good = newBrowser('a');
    assert.deepStrictEqual(WebPush.parseSubscription(good), good);
    for (const host of ['fcm.googleapis.com', 'web.push.apple.com', 'db5p.notify.windows.com']) {
      assert.ok(WebPush.parseSubscription(newBrowser('a', host)), host);
    }
    const at = (endpoint) => ({ ...good, endpoint });
    for (const bad of [
      null,
      'x',
      {},
      at('http://updates.push.services.mozilla.com/x'),
      at('https://updates.push.services.mozilla.com:8443/x'),
      at('https://user@updates.push.services.mozilla.com/x'),
      at('https://127.0.0.1/x'),
      at('https://neronet-backend:5000/x'),
      at('https://push.apple.com.example.org/x'),
      at('https://evilpush.apple.com/x'),
      at('https://fcm.googleapis.com.example.org/x'),
      { ...good, keys: { ...good.keys, auth: 'short' } },
      { ...good, keys: { ...good.keys, p256dh: Buffer.alloc(65, 4).toString('base64url') } }
    ]) {
      assert.strictEqual(WebPush.parseSubscription(bad), null, JSON.stringify(bad));
    }
  });
});

describe('alerts', () => {
  let db;
  let pool;
  let app;
  const as = {};
  let heard;
  let outcome;

  const call = (who, method, path, body) =>
    request(app)[method](`/api/alerts${path}`).set('Authorization', `Bearer ${as[who]}`).send(body);
  const turnOn = async (who, name = who) => {
    const subscription = newBrowser(name);
    const res = await call(who, 'put', '/browser', { subscription, label: 'Firefox', language: 'it' });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body.id;
  };
  const until = async (what) => {
    for (let i = 0; i < 100 && !(await what()); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  };
  /** What each browser heard in a sweep, as 'browser: kind count'. */
  const told = async (options) => {
    heard = [];
    await AlertService.sweep(options);
    return heard.map(([name, m]) => `${name}: ${m.kind} ${m.count}`).sort();
  };

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    await pool.query(
      `INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'Home', 'alr'), ('${OTHER}', 'Else', 'alr-other')`
    );
    for (const [who, role, org] of [
      ['owner', 'super-admin', ORG],
      ['admin', 'admin', ORG],
      ['member', 'user', ORG],
      ['stranger', 'admin', OTHER]
    ]) {
      const id = `usr-alr-${who}`;
      await pool.query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $2, $3, 'x', $4, $5)`,
        [id, `alr${who}`, `${who}@alr.local`, role, org]
      );
      await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
        `mem-alr-${who}`,
        id,
        org,
        role === 'user' ? 'member' : 'admin'
      ]);
      as[who] = await issueConsoleTestToken({ id, username: `alr${who}`, role, organization_id: org });
    }
    const node = (id, role, address, compartment = null) =>
      pool.query(
        `INSERT INTO nodes (id, user_id, name, public_key, role, organization_id, overlay_ipv4, overlay_ipv6, compartment_id,
                            last_heartbeat, is_healthy)
         VALUES ($1, 'usr-alr-owner', $1, $2, $3, '${ORG}', $4, $5, $6, NOW(), TRUE)`,
        [id, crypto.randomBytes(32).toString('hex'), role, address, `fd90::${address.split('.')[3]}`, compartment]
      );
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, is_hidden) VALUES ('cmp-alr-hidden', '${ORG}', 'h', 'h', TRUE)`
    );
    await node('alr-nas', 'CLIENT_ORIGIN', '100.90.0.1');
    await node('alr-laptop', 'CLIENT_ORIGIN', '100.90.0.2');
    await node('alr-exit', 'EXIT_BRIDGE', '100.90.0.3');
    await node('alr-secret', 'EXIT_BRIDGE', '100.90.0.4', 'cmp-alr-hidden');
    await pool.query(
      `INSERT INTO decoys (id, organization_id, node_id, kind, port) VALUES ('dcy-1', '${ORG}', 'alr-nas', 'files', 445),
         ('dcy-h', '${ORG}', 'alr-secret', 'files', 445)`
    );
    await pool.query(
      `INSERT INTO services (id, organization_id, node_id, name, port) VALUES ('svc-alr', '${ORG}', 'alr-nas', 'Photos', 2283)`
    );
    AlertService.setPush(async (subscription, message, server) => {
      assert.strictEqual(bytes(server.privateKey).length, 32, 'the opened key');
      heard.push([subscription.endpoint.split('/').at(-1), message]);
      return outcome;
    });
  });

  beforeEach(async () => {
    outcome = 'sent';
    heard = [];
    await makeAccountsLongStanding(pool);
    await pool.query('DELETE FROM alert_browsers');
    await pool.query('DELETE FROM alerts_told');
    await pool.query('DELETE FROM decoy_touches');
    await pool.query('DELETE FROM service_requests');
    await pool.query('DELETE FROM open_requests');
    await pool.query('UPDATE nodes SET last_heartbeat = NOW(), admission_hold = NULL WHERE organization_id = $1', [
      ORG
    ]);
  });

  after(async () => {
    AlertService.setPush(null);
    await settleAuditWrites();
    await db.cleanup();
  });

  const touch = (id, decoy = 'dcy-1', source = 'alr-laptop', spoke = 1) =>
    pool.query(
      `INSERT INTO decoy_touches (id, decoy_id, source_node_id, source_address, opened, spoke, first_at, last_at, last_address)
       VALUES ($1, $2, $3, $1, 1, $4, NOW(), NOW(), $1)`,
      [id, decoy, source, spoke]
    );

  it('is for administrators, each with their own browsers', async () => {
    const body = { subscription: newBrowser('member'), label: 'Firefox', language: 'en' };
    assert.strictEqual((await call('member', 'put', '/browser', body)).status, 403);
    assert.strictEqual((await call('member', 'get', '')).body.may_turn_on, false);
    const id = await turnOn('admin');
    const mine = (await call('admin', 'get', '')).body;
    assert.strictEqual(bytes(mine.public_key).length, 65);
    assert.deepStrictEqual(
      mine.browsers.map((b) => [b.id, b.label, b.sent_at]),
      [[id, 'Firefox', null]]
    );
    await pool.query('UPDATE alert_browsers SET organization_id = $1 WHERE id = $2', [OTHER, id]);
    assert.strictEqual((await call('admin', 'get', '')).body.browsers.length, 1, 'also of another organisation');
    await pool.query('UPDATE alert_browsers SET organization_id = $1 WHERE id = $2', [ORG, id]);
    const theirs = (await call('owner', 'get', '')).body;
    assert.deepStrictEqual([theirs.public_key, theirs.browsers], [mine.public_key, []]);
    assert.strictEqual((await call('owner', 'delete', `/browser/${id}`)).status, 404);
    assert.strictEqual((await call('owner', 'post', `/browser/${id}/trial`)).status, 404);
    assert.deepStrictEqual((await call('admin', 'post', `/browser/${id}/trial`)).body, { outcome: 'sent' });
    assert.deepStrictEqual(heard, [['admin', { kind: 'trial', language: 'it' }]]);
    assert.strictEqual((await call('admin', 'delete', `/browser/${id}`)).status, 200);
    assert.deepStrictEqual((await call('admin', 'get', '')).body.browsers, []);

    const { rows } = await pool.query('SELECT private_key FROM push_identity');
    assert.ok(rows.length === 1 && !/^[\w-]{43}$/.test(rows[0].private_key), 'one identity, sealed');

    // What a browser knows of itself when somebody signs out in it, and it is theirs only.
    await turnOn('admin');
    const hash = crypto.createHash('sha256').update(newBrowser('admin').endpoint).digest('hex');
    assert.strictEqual((await call('owner', 'delete', `/browser/${hash}`)).status, 404);
    assert.strictEqual((await call('admin', 'delete', `/browser/${hash}`)).status, 200);
  });

  it('lets somebody who was an administrator see and remove their browsers, and nothing else', async () => {
    const id = await turnOn('admin');
    await pool.query("UPDATE users SET role = 'user' WHERE id = 'usr-alr-admin'");
    await pool.query("UPDATE memberships SET role = 'member' WHERE id = 'mem-alr-admin'");
    try {
      const { status, body } = await call('admin', 'get', '');
      assert.deepStrictEqual([status, body.may_turn_on, body.browsers.map((b) => b.id)], [200, false, [id]]);
      assert.strictEqual((await call('admin', 'post', `/browser/${id}/trial`)).status, 403);
      assert.strictEqual((await call('member', 'delete', `/browser/${id}`)).status, 404);
      assert.strictEqual((await call('admin', 'delete', `/browser/${id}`)).status, 200);
    } finally {
      await pool.query("UPDATE users SET role = 'admin' WHERE id = 'usr-alr-admin'");
      await pool.query("UPDATE memberships SET role = 'admin' WHERE id = 'mem-alr-admin'");
    }
  });

  it('refuses what is not a browser', async () => {
    const good = { subscription: newBrowser('x'), label: 'Firefox', language: 'en' };
    const inside = { ...good.subscription, endpoint: 'https://neronet-valkey:6379/' };
    for (const bad of [{}, { subscription: inside }, { label: '<b>' }, { label: '' }, { language: 'xx' }]) {
      const body = Object.keys(bad).length ? { ...good, ...bad } : {};
      assert.strictEqual((await call('admin', 'put', '/browser', body)).status, 400, JSON.stringify(bad));
    }
  });

  it('tells each administrator once, and again when it happens again', async () => {
    await turnOn('admin');
    await turnOn('owner');
    await turnOn('stranger');
    assert.deepStrictEqual(await told(), []);
    await touch('t1');
    await touch('t2');
    assert.deepStrictEqual(await told(), ['admin: decoy 2', 'owner: decoy 2']);
    assert.deepStrictEqual(await told(), []);
    await touch('t3');
    assert.deepStrictEqual(await told(), ['admin: decoy 1', 'owner: decoy 1']);
    // Somebody who only looks is no alarm (ADR 0055), until they speak.
    await touch('t4', 'dcy-1', 'alr-laptop', 0);
    assert.deepStrictEqual(await told(), []);
    await pool.query("UPDATE decoy_touches SET spoke = 1 WHERE id = 't4'");
    assert.deepStrictEqual(await told(), ['admin: decoy 1', 'owner: decoy 1']);
    // Nothing in the message names a device, an address or a person.
    assert.deepStrictEqual(heard[0][1], { kind: 'decoy', count: 1, language: 'it' });
  });

  it('does not tell a new browser again what a sweep told it meanwhile', async () => {
    await touch('t1');
    await AlertService.sweep();
    const { id, since } = await AlertService.addBrowser('usr-alr-owner', ORG, newBrowser('owner'), {
      label: 'Firefox',
      language: 'it'
    });
    await touch('t2');
    assert.deepStrictEqual(await told(), ['owner: decoy 1']);
    heard = [];
    await AlertService.catchUp(id, since);
    assert.deepStrictEqual(heard, [['owner', { kind: 'decoy', count: 1, language: 'it' }]], 'only the one of before');
  });

  it('tells the first browser what a sweep marked for nobody while it was turned on', async () => {
    await touch('t1');
    const pool = require('../db/index').getPgPool();
    const query = pool.query;
    let added;
    pool.query = async function (text, ...rest) {
      const answer = await query.call(pool, text, ...rest);
      if (text === 'SELECT 1 FROM alert_browsers LIMIT 1') {
        pool.query = query;
        assert.strictEqual(answer.rowCount, 0);
        added = await AlertService.addBrowser('usr-alr-owner', ORG, newBrowser('owner'), {
          label: 'Firefox',
          language: 'it'
        });
      }
      return answer;
    };
    await AlertService.sweep();
    pool.query = query;
    assert.deepStrictEqual(heard, []);
    await AlertService.catchUp(added.id, added.since);
    assert.deepStrictEqual(heard, [['owner', { kind: 'decoy', count: 1, language: 'it' }]]);
  });

  it('tells once when several instances look at the same time', async () => {
    await turnOn('admin');
    await touch('t1');
    await Promise.all([1, 2, 3, 4].map(() => AlertService.sweep()));
    assert.strictEqual(heard.length, 1);
  });

  it('tells of a device and of a request that wait', async () => {
    await turnOn('admin');
    await pool.query("UPDATE nodes SET admission_hold = 'pending_approval' WHERE id = 'alr-laptop'");
    await pool.query(
      "INSERT INTO service_requests (id, service_id, user_id, minutes) VALUES ('rq', 'svc-alr', 'usr-alr-member', 60)"
    );
    assert.deepStrictEqual(await told(), ['admin: device 1', 'admin: request 1']);
  });

  it('tells of a request for something not listed, without its words', async () => {
    await turnOn('admin');
    await pool.query(
      `INSERT INTO open_requests (id, organization_id, user_id, wanted) VALUES ('orq', '${ORG}', 'usr-alr-member', 'Proxmox')`
    );
    assert.deepStrictEqual(await told(), ['admin: request 1']);
    assert.doesNotMatch(JSON.stringify(heard), /Proxmox/);
  });

  it('tells of a file space that waits, and of a new password for one', async () => {
    await turnOn('admin');
    await pool.query(
      `INSERT INTO space_providers (id, organization_id, name, host, max_gib, token_hash)
       VALUES ('spp-alr', '${ORG}', 'Home', 'fs.example.org', 10, repeat('a', 64))`
    );
    await pool.query(
      `INSERT INTO spaces (id, provider_id, user_id, name, size_gib) VALUES ('spc-alr', 'spp-alr', 'usr-alr-member', 'anna', 5)`
    );
    assert.deepStrictEqual(await told(), ['admin: space 1']);
    await pool.query("UPDATE spaces SET status = 'open', number = 7, password_at = NOW()");
    assert.deepStrictEqual(await told(), []);
    await pool.query('UPDATE spaces SET password_asked_at = NOW()');
    assert.deepStrictEqual(await told(), ['admin: space-command 1']);
    // Taking it back and asking again does not ring each time.
    await pool.query('UPDATE spaces SET password_asked_at = NULL');
    await told();
    await pool.query('UPDATE spaces SET password_asked_at = NOW()');
    assert.deepStrictEqual(await told(), []);
    // A closing that only the owner of the file server can do. Any other refusal is tried again, and says nothing.
    await pool.query("UPDATE spaces SET status = 'closing'");
    await pool.query(
      `INSERT INTO space_orders (id, space_id, kind, status, refusal, expires_at)
       VALUES ('spo-alr', 'spc-alr', 'close', 'refused', 'busy', NOW())`
    );
    assert.deepStrictEqual(await told(), []);
    await pool.query("UPDATE space_orders SET refusal = 'not_ours'");
    assert.deepStrictEqual(await told(), ['admin: space-command 1']);
    // Open there and unknown here. Each is news once.
    const unknown = (...numbers) =>
      pool.query('UPDATE space_providers SET unknown_spaces = $1', [
        JSON.stringify(numbers.map((number) => ({ number, name: 'bruno' })))
      ]);
    await unknown(8, 9);
    assert.deepStrictEqual(await told(), ['admin: space-command 2']);
    await unknown(8, 9, 10);
    assert.deepStrictEqual(await told(), ['admin: space-command 1']);
    // Its service is on a hidden device: nothing, to anybody.
    await pool.query('DELETE FROM alerts_told');
    await pool.query(
      `INSERT INTO services (id, organization_id, node_id, name, port) VALUES ('svc-alr-h', '${ORG}', 'alr-secret', 'Files', 445)`
    );
    await pool.query("UPDATE space_providers SET service_id = 'svc-alr-h'");
    assert.deepStrictEqual(await told(), []);
    await pool.query("DELETE FROM space_providers WHERE id = 'spp-alr'");
    await pool.query("DELETE FROM services WHERE id = 'svc-alr-h'");
  });

  it('tells when a device others go through is silent, and stays quiet about laptops and about its own absence', async () => {
    await turnOn('admin');
    const silentFor = (id, time) =>
      pool.query('UPDATE nodes SET last_heartbeat = NOW() - $2::interval WHERE id = $1', [id, time]);
    await silentFor('alr-laptop', '1 hour');
    await silentFor('alr-exit', '9 minutes');
    assert.deepStrictEqual(await told(), []);
    await silentFor('alr-exit', '11 minutes');
    assert.deepStrictEqual(await told({ settled: false }), [], 'the server has only just started');
    assert.deepStrictEqual(await told(), ['admin: silent 1']);
    // Back, and gone again within the hour: once is enough. Later it is news.
    await silentFor('alr-exit', '0 minutes');
    await told();
    await silentFor('alr-exit', '11 minutes');
    assert.deepStrictEqual(await told(), []);
    await pool.query("UPDATE alerts_told SET told_at = NOW() - INTERVAL '2 hours'");
    await silentFor('alr-exit', '0 minutes');
    assert.deepStrictEqual(await told({ settled: false }), []);
    assert.strictEqual((await pool.query('SELECT 1 FROM alerts_told')).rowCount, 1);
    await told();
    await silentFor('alr-exit', '11 minutes');
    assert.deepStrictEqual(await told(), ['admin: silent 1']);
    // Put away for good.
    await pool.query('DELETE FROM alerts_told');
    await silentFor('alr-exit', '8 days');
    assert.deepStrictEqual(await told(), []);
  });

  it('tells of a device that came back for a moment, once the hour is over', async () => {
    await turnOn('admin');
    const silentFor = (time) =>
      pool.query("UPDATE nodes SET last_heartbeat = NOW() - $1::interval WHERE id = 'alr-exit'", [time]);
    await silentFor('11 minutes');
    assert.deepStrictEqual(await told(), ['admin: silent 1']);
    await silentFor('0 minutes');
    assert.deepStrictEqual(await told(), []);
    await silentFor('11 minutes');
    assert.deepStrictEqual(await told(), []);
    await pool.query("UPDATE alerts_told SET told_at = NOW() - INTERVAL '61 minutes'");
    assert.deepStrictEqual(await told({ settled: false }), [], 'not known yet');
    const heardByAll = await Promise.all([1, 2, 3].map(() => AlertService.sweep()));
    assert.deepStrictEqual(heardByAll.sort(), [0, 0, 1]);
    // It stayed silent: nothing new, however long.
    await pool.query("UPDATE alerts_told SET told_at = NOW() - INTERVAL '61 minutes'");
    assert.deepStrictEqual(await told(), []);
  });

  it('tells once more what a stop of the server cut off', async () => {
    await turnOn('admin');
    await touch('t1');
    assert.deepStrictEqual(await told(), ['admin: decoy 1']);
    const cutOff = (minutes) =>
      pool.query('UPDATE alerts_told SET finished_at = NULL, told_at = NOW() - make_interval(mins => $1)', [minutes]);
    await cutOff(1);
    assert.deepStrictEqual(await told(), [], 'it may still be on its way');
    await cutOff(3);
    assert.deepStrictEqual(await told(), ['admin: decoy 1']);
    await pool.query("UPDATE alerts_told SET told_at = NOW() - INTERVAL '3 minutes'");
    assert.deepStrictEqual(await told(), [], 'that one arrived');
    await cutOff(3);
    assert.deepStrictEqual(await told(), [], 'a server that keeps stopping does not keep ringing');
  });

  it('tells again what the push service did not take, until somebody has it', async () => {
    await turnOn('admin');
    await touch('t1');
    const later = () => pool.query("UPDATE alerts_told SET told_at = NOW() - INTERVAL '3 minutes'");
    outcome = 'failed';
    for (let n = 0; n < 4; n++) {
      assert.strictEqual(await AlertService.sweep(), 0);
      await later();
    }
    outcome = 'sent';
    heard.length = 0;
    assert.deepStrictEqual(await told(), ['admin: decoy 1']);
    await later();
    assert.deepStrictEqual(await told(), []);
  });

  it('does not depend on the key of any organisation, and loses no alert without its own', async () => {
    await turnOn('admin');
    await pool.query("UPDATE organization_keys SET status = 'destroyed' WHERE organization_id = 'org-default'");
    const { rows } = await pool.query('SELECT private_key FROM push_identity');
    await touch('t1');
    await pool.query("UPDATE push_identity SET private_key = 'sbk2:0000000000000000:AAAA'");
    await assert.rejects(AlertService.sweep());
    await pool.query('UPDATE push_identity SET private_key = $1', [rows[0].private_key]);
    assert.deepStrictEqual(await told(), ['admin: decoy 1']);
  });

  it('keeps its identity when the key of the server is replaced', async () => {
    const saved = { SHRED_KEK_SECRET: config.SHRED_KEK_SECRET, SHRED_KEK_PREVIOUS: config.SHRED_KEK_PREVIOUS };
    const before = await AlertService.openIdentity();
    try {
      Object.assign(config, { SHRED_KEK_PREVIOUS: saved.SHRED_KEK_SECRET, SHRED_KEK_SECRET: 'x'.repeat(48) });
      assert.deepStrictEqual(await AlertService.openIdentity(), before);
      config.SHRED_KEK_PREVIOUS = null;
      assert.deepStrictEqual(await AlertService.openIdentity(), before, 'the old key can be destroyed');
    } finally {
      Object.assign(config, saved);
      await pool.query('DELETE FROM push_identity');
    }
  });

  it('is refused to whoever would never be told', async () => {
    await pool.query("DELETE FROM memberships WHERE id = 'mem-alr-owner'");
    const res = await call('owner', 'put', '/browser', {
      subscription: newBrowser('o'),
      label: 'Firefox',
      language: 'en'
    });
    await pool.query(
      `INSERT INTO memberships (id, user_id, organization_id, role) VALUES ('mem-alr-owner', 'usr-alr-owner', '${ORG}', 'admin')`
    );
    assert.deepStrictEqual([res.status, res.body.code], [403, 'not_a_member']);
  });

  it('says nothing of hidden devices', async () => {
    await turnOn('owner');
    await touch('t1', 'dcy-h');
    await touch('t2', 'dcy-1', 'alr-secret');
    await pool.query("UPDATE nodes SET last_heartbeat = NOW() - INTERVAL '1 hour' WHERE id = 'alr-secret'");
    assert.deepStrictEqual(await told(), []);
  });

  it('stops telling who may no longer act', async () => {
    await turnOn('admin');
    await pool.query("UPDATE users SET role = 'user' WHERE id = 'usr-alr-admin'");
    await touch('t1');
    assert.deepStrictEqual(await told(), []);
    await pool.query("UPDATE users SET role = 'admin', status = 'suspended' WHERE id = 'usr-alr-admin'");
    await touch('t2');
    assert.deepStrictEqual(await told(), []);
    await pool.query("UPDATE users SET status = 'active' WHERE id = 'usr-alr-admin'");
    await touch('t3');
    assert.deepStrictEqual(await told(), ['admin: decoy 1']);
    await pool.query("DELETE FROM memberships WHERE id = 'mem-alr-admin'");
    assert.strictEqual((await pool.query('SELECT 1 FROM alert_browsers')).rowCount, 0);
    await pool.query(
      `INSERT INTO memberships (id, user_id, organization_id, role) VALUES ('mem-alr-admin', 'usr-alr-admin', '${ORG}', 'admin')`
    );
  });

  describe('a new administrator', () => {
    const add = (id, role = 'user') =>
      pool.query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id)
         VALUES ($1::text, $1::text, $1::text || '@alr.local', $2, $3, '${ORG}')`,
        [id, OWN_PASSWORD_HASH, role]
      );
    const joins = (id, role) =>
      pool.query(
        `INSERT INTO memberships (id, user_id, organization_id, role, authority_since)
         VALUES ('mem-' || $1::text, $1::text, '${ORG}', $2, NOW())`,
        [id, role]
      );
    const afterThePause = () => pool.query("UPDATE alerts_told SET told_at = told_at - INTERVAL '11 minutes'");
    const tokenOf = (id, role) => issueConsoleTestToken({ id, username: id, role, organization_id: ORG });

    it('is told of to the others who run the organisation, once, and not to people of another or to the new one', async () => {
      await add('alr-runs');
      await joins('alr-runs', 'owner');
      await pool.query("UPDATE memberships SET authority_since = NOW() - INTERVAL '2 days' WHERE user_id = 'alr-runs'");
      as.runs = await tokenOf('alr-runs', 'user');
      await add('alr-fresh');
      await joins('alr-fresh', 'member');
      as.fresh = await tokenOf('alr-fresh', 'user');
      for (const who of ['owner', 'admin', 'runs', 'stranger']) await turnOn(who);
      assert.deepStrictEqual(await told(), [], 'a member is no news');

      await pool.query("UPDATE memberships SET role = 'admin' WHERE user_id = 'alr-fresh'");
      await turnOn('fresh');
      await touch('t-new');
      assert.deepStrictEqual(await told(), [
        'admin: administrator 1',
        'admin: decoy 1',
        'owner: administrator 1',
        'owner: decoy 1',
        // They run the organisation without a role on the platform: what waits is not theirs to act on, this is.
        'runs: administrator 1'
      ]);
      assert.deepStrictEqual(await told(), []);

      await pool.query("UPDATE users SET role = 'super-admin', password_hash = $1 WHERE id = 'usr-alr-owner'", [
        OWN_PASSWORD_HASH
      ]);
      const change = { password: 'chosen-by-another', current_password: OWN_PASSWORD };
      const reset = (id, token) =>
        request(app).put(`/api/users/${id}`).set('Authorization', `Bearer ${token}`).send(change);
      await pool.query(
        "UPDATE memberships SET authority_since = NOW() - INTERVAL '2 days' WHERE user_id = 'alr-fresh'"
      );
      assert.deepStrictEqual(await told(), []);
      assert.strictEqual((await reset('alr-runs', as.runs)).status, 200);
      await afterThePause();
      assert.deepStrictEqual(await told(), [], 'their own password, changed by themselves');
      assert.strictEqual((await reset('alr-fresh', as.owner)).status, 200);
      assert.deepStrictEqual(await told(), [
        'admin: administrator 1',
        // The person themselves, in other words.
        'fresh: password 1',
        'owner: administrator 1',
        'runs: administrator 1'
      ]);
      await pool.query("DELETE FROM users WHERE id IN ('alr-runs', 'alr-fresh')");
    });

    it('of the platform is told of to the others of the platform, wherever they are', async () => {
      await pool.query("UPDATE users SET role = 'super-admin' WHERE id = 'usr-alr-stranger'");
      await pool.query("UPDATE users SET authority_since = NOW() - INTERVAL '2 days' WHERE id = 'usr-alr-stranger'");
      as.stranger = await issueConsoleTestToken({
        id: 'usr-alr-stranger',
        username: 'alrstranger',
        role: 'super-admin',
        organization_id: OTHER
      });
      for (const who of ['owner', 'admin', 'stranger']) await turnOn(who);
      await add('alr-second', 'super-admin');
      await pool.query("UPDATE users SET authority_since = NOW() WHERE id = 'alr-second'");
      assert.deepStrictEqual(await told(), ['owner: administrator 1', 'stranger: administrator 1']);
      await pool.query("DELETE FROM users WHERE id = 'alr-second'");
      await pool.query("UPDATE users SET role = 'admin' WHERE id = 'usr-alr-stranger'");
    });

    it('rings once in ten minutes for an organisation, however often roles change, and then says how many people', async () => {
      for (const id of ['alr-a', 'alr-b', 'alr-c']) {
        await add(id);
        await joins(id, 'member');
      }
      await turnOn('admin');
      const role = (id, name) => pool.query('UPDATE memberships SET role = $2 WHERE user_id = $1', [id, name]);
      await role('alr-a', 'admin');
      assert.deepStrictEqual(await told(), ['admin: administrator 1']);
      for (let i = 0; i < 5; i++) {
        await role('alr-a', 'member');
        await role('alr-a', 'admin');
        assert.deepStrictEqual(await told(), []);
      }
      await role('alr-b', 'admin');
      await role('alr-c', 'owner');
      assert.deepStrictEqual(await told(), []);
      await afterThePause();
      assert.deepStrictEqual(await told(), ['admin: administrator 3']);
      await afterThePause();
      assert.deepStrictEqual(await told(), []);
      await pool.query("DELETE FROM users WHERE id IN ('alr-a', 'alr-b', 'alr-c')");
    });

    it('of another organisation is told of to who runs the platform, also when nobody there listens', async () => {
      await pool.query("UPDATE users SET role = 'super-admin' WHERE id = 'usr-alr-owner'");
      await makeAccountsLongStanding(pool);
      for (const who of ['owner', 'admin']) await turnOn(who);
      await add('alr-else');
      await pool.query(
        `INSERT INTO memberships (id, user_id, organization_id, role, authority_since)
         VALUES ('mem-alr-else', 'alr-else', '${OTHER}', 'owner', NOW())`
      );
      assert.deepStrictEqual(await told(), ['owner: administrator 1']);
      await pool.query("DELETE FROM users WHERE id = 'alr-else'");
    });
  });

  it('loses nothing while nobody listens: the first browser hears what is still open', async () => {
    assert.strictEqual((await call('admin', 'get', '')).body.anybody_hears, false);
    await touch('t1');
    assert.deepStrictEqual(await told(), []);
    assert.deepStrictEqual(await told(), []);
    heard = [];
    await turnOn('admin');
    await until(() => heard.length > 0);
    assert.deepStrictEqual(heard, [['admin', { kind: 'decoy', count: 1, language: 'it' }]]);
    assert.strictEqual((await call('admin', 'get', '')).body.anybody_hears, true);
    await until(async () => (await pool.query('SELECT 1 FROM alerts_told WHERE reached')).rowCount === 1);
    await pool.query("UPDATE alerts_told SET told_at = NOW() - INTERVAL '2 hours'");
    assert.deepStrictEqual(await told(), [], 'once is enough');
  });

  it('tries again after an hour when an alert reached nobody', async () => {
    const id = await turnOn('admin');
    outcome = 'failed';
    await touch('t1');
    AlertService.setRetries([0]);
    try {
      await AlertService.sweep();
      assert.strictEqual((await call('admin', 'get', '')).body.anybody_hears, false, 'the last one did not arrive');
      outcome = 'sent';
      assert.deepStrictEqual(await told(), []);
      await pool.query("UPDATE alerts_told SET told_at = NOW() - INTERVAL '2 hours'");
      assert.deepStrictEqual(await told(), ['admin: decoy 1']);
      assert.ok(id);
    } finally {
      AlertService.setRetries(null);
    }
  });

  it('tells when the computer with the storage server goes dark, and gives one that said it stops its time', async () => {
    await turnOn('admin');
    const storage = (heardAt, stopped) =>
      pool.query(
        `INSERT INTO storage_servers (node_id, server, heard_at, open, stopped) VALUES ('alr-nas', 's1', NOW() - $1::interval, '[]', $2)
         ON CONFLICT (node_id, server) DO UPDATE SET heard_at = EXCLUDED.heard_at, stopped = EXCLUDED.stopped`,
        [heardAt, stopped]
      );
    try {
      await pool.query("UPDATE nodes SET last_heartbeat = NOW() - INTERVAL '11 minutes' WHERE id = 'alr-nas'");
      await storage('11 minutes', true);
      assert.deepStrictEqual(await told(), []);
      await storage('11 minutes', false);
      assert.deepStrictEqual(await told(), ['admin: silent 1']);
      await pool.query('DELETE FROM alerts_told');
      await storage('3 hours', true);
      assert.deepStrictEqual(await told(), ['admin: silent 1']);
    } finally {
      await pool.query('DELETE FROM storage_servers');
    }
  });

  it('says once that the server was off, from when to when, and what did not come back', async () => {
    const seenAgo = (time) =>
      pool.query('UPDATE server_alive SET seen_at = NOW() - $1::interval', [time]).then(() => ServerStops.look());
    const stops = async () =>
      (await pool.query('SELECT ROUND(EXTRACT(EPOCH FROM back_at - stopped_at) / 60)::int AS m FROM server_stops'))
        .rows;
    const shown = async (who) =>
      (await request(app).get('/api/storage').set('Authorization', `Bearer ${as[who]}`)).body.server_stop;
    await turnOn('admin');
    await turnOn('owner');
    try {
      await ServerStops.look();
      await seenAgo('4 minutes');
      assert.deepStrictEqual(await stops(), [], 'an update is not worth a word');
      assert.strictEqual(await shown('owner'), null);

      await Promise.all([seenAgo('28 minutes'), ServerStops.look()]);
      assert.deepStrictEqual(await stops(), [{ m: 28 }]);
      assert.deepStrictEqual(await told({ settled: false }), [], 'not known yet whether all is back');
      // The power goes again five minutes later: one time off.
      await pool.query(
        "UPDATE server_stops SET stopped_at = stopped_at - INTERVAL '15 min', back_at = back_at - INTERVAL '15 min'"
      );
      await seenAgo('10 minutes');
      assert.deepStrictEqual(await stops(), [{ m: 43 }]);

      await pool.query("UPDATE nodes SET last_heartbeat = NOW() - INTERVAL '50 minutes' WHERE id = 'alr-exit'");
      assert.deepStrictEqual(
        await told(),
        ['admin: silent 1', 'owner: server-off 1'],
        'one message to who hears of both'
      );
      const { from, to, away } = heard.find(([name]) => name === 'owner')[1];
      assert.strictEqual(away, 1);
      assert.strictEqual(Math.round((to - from) / 60_000), 43);
      assert.deepStrictEqual(Object.keys(await shown('owner')), ['stopped_at', 'back_at', 'seen_by']);
      assert.strictEqual(await shown('admin'), undefined);

      // A restart in between is no end of it.
      await pool.query("UPDATE alerts_told SET told_at = NOW() - INTERVAL '2 hours'");
      assert.deepStrictEqual(await told({ settled: false }), []);
      assert.deepStrictEqual(await told(), []);
    } finally {
      await pool.query('DELETE FROM server_stops');
    }
  });

  it('waits for the devices after a time off that another instance found, or that nobody has looked at yet', async () => {
    try {
      await pool.query('DELETE FROM server_alive');
      await ServerStops.look();
      assert.strictEqual(await AlertService.backLately(), false);
      // The database answers again: the sweep comes before the look.
      await pool.query("UPDATE server_alive SET seen_at = NOW() - INTERVAL '12 minutes'");
      assert.strictEqual(await AlertService.backLately(), true);
      await ServerStops.look();
      assert.strictEqual(await AlertService.backLately(), true);
      await pool.query("UPDATE server_stops SET back_at = NOW() - INTERVAL '11 minutes'");
      assert.strictEqual(await AlertService.backLately(), false);
    } finally {
      await pool.query('DELETE FROM server_stops');
    }
  });

  it('does not say that everything is back when a device was told as silent before the server went off', async () => {
    await turnOn('owner');
    try {
      await ServerStops.look();
      await pool.query("UPDATE nodes SET last_heartbeat = NOW() - INTERVAL '50 minutes' WHERE id = 'alr-exit'");
      const first = await told();
      assert.deepStrictEqual(first, ['owner: silent 1']);
      await pool.query("UPDATE server_alive SET seen_at = NOW() - INTERVAL '28 minutes'");
      await ServerStops.look();
      assert.deepStrictEqual(await told(), ['owner: server-off 1']);
      assert.strictEqual(heard[0][1].away, 1, 'the exit is still silent');
    } finally {
      await pool.query('DELETE FROM server_stops');
    }
  });

  it('tells who runs the platform, and nobody else, that the disk of the server fills up', async () => {
    const GIB = 2 ** 30;
    const free = (gib) =>
      ServerDisk.setMeasure(async () => ({ bavail: Math.round(gib * GIB), blocks: 100 * GIB, bsize: 1 })) ||
      ServerDisk.look();
    const seen = async (who) =>
      (await request(app).get('/api/storage').set('Authorization', `Bearer ${as[who]}`)).body.server_disk;
    await turnOn('admin');
    await turnOn('owner');
    try {
      await free(50);
      assert.deepStrictEqual(await told(), []);
      assert.strictEqual(await seen('owner'), null);
      await free(2.9);
      assert.deepStrictEqual(await told(), ['owner: server-disk 1']);
      assert.deepStrictEqual(await seen('owner'), {
        level: 'low',
        free_bytes: Math.round(2.9 * GIB),
        total_bytes: 100 * GIB
      });
      assert.strictEqual(await seen('admin'), undefined);
      await free(3.1);
      assert.strictEqual((await seen('owner')).level, 'low', 'a little above the limit is not fine yet');
      await pool.query("UPDATE alerts_told SET told_at = NOW() - INTERVAL '11 minutes'");
      await free(0.5);
      assert.deepStrictEqual(await told(), ['owner: server-disk 1'], 'full is news again');
      await free(4);
      assert.strictEqual(await seen('owner'), null);
    } finally {
      await pool.query('DELETE FROM server_disk');
    }
    assert.strictEqual(
      ServerDisk.levelOf(1.9 * GIB, 8 * GIB, 'fine'),
      'fine',
      'a small disk is not full from the first day'
    );
  });

  it('tells who runs the platform, each day, before the switch erases everything, and when somebody changes it', async () => {
    await turnOn('admin');
    await turnOn('owner');
    const { rows } = await pool.query("SELECT id FROM users WHERE role = 'super-admin' LIMIT 1");
    const erasesAt = async (who) =>
      (await request(app).get('/api/storage').set('Authorization', `Bearer ${as[who]}`)).body.erases_at;
    const left = (hours, more = '') =>
      pool.query(
        `UPDATE dead_man_switch SET next_deadline_at = NOW() + $1 * INTERVAL '1 hour' ${more} WHERE id = 'dms-soon'`,
        [hours]
      );
    try {
      await pool.query(
        `INSERT INTO dead_man_switch (id, user_id, switch_tier, passphrase_hash, heartbeat_interval_seconds, next_deadline_at)
         VALUES ('dms-soon', $1, 'owner_global', 'x', 30 * 86400, NOW() + INTERVAL '30 days')`,
        [rows[0].id]
      );
      assert.deepStrictEqual(await told(), []);
      assert.strictEqual(await erasesAt('owner'), null);
      // The server was off for long: the time is given back before anything is said.
      await left(-5, ", updated_at = NOW() - INTERVAL '6 minutes'");
      assert.deepStrictEqual(await told(), []);
      await left(7 * 24 - 1, ', updated_at = NOW()');
      assert.deepStrictEqual(await told(), ['owner: erase-soon 1']);
      assert.ok(await erasesAt('owner'));
      assert.strictEqual(await erasesAt('admin'), undefined);
      await left(6 * 24 + 1);
      assert.deepStrictEqual(await told(), []);
      await left(6 * 24 - 1);
      assert.deepStrictEqual(await told(), ['owner: erase-soon 1'], 'a day less is news again');
      await left(23);
      assert.deepStrictEqual(await told(), ['owner: erase-soon 1']);
      await left(22);
      assert.deepStrictEqual(await told(), []);
      // The clock stepped, and the time has not been given back yet.
      await left(-5, ", updated_at = NOW() - INTERVAL '6 minutes'");
      assert.strictEqual(await erasesAt('owner'), null);
      // One of a day, from before a week was the least: once, with a quarter of it left.
      await left(
        7,
        ", heartbeat_interval_seconds = 86400, last_heartbeat_at = NOW() + INTERVAL '1 second', updated_at = NOW()"
      );
      assert.deepStrictEqual(await told(), []);
      await left(5);
      assert.deepStrictEqual(await told(), ['owner: erase-soon 1']);
      await left(2);
      assert.deepStrictEqual(await told(), []);
      // A switch of a person says nothing of erasing: its person is only asked to confirm (personal_switch.test.js).
      await pool.query(
        "UPDATE dead_man_switch SET switch_tier = 'personal_user', user_id = 'usr-alr-owner' WHERE id = 'dms-soon'"
      );
      await pool.query('DELETE FROM alerts_told');
      assert.deepStrictEqual(await told(), ['owner: confirm 1']);
      // Who set it or turned it off hears it too: it may have been somebody else with their password.
      await pool.query("DELETE FROM dead_man_switch WHERE id = 'dms-soon'");
      const own = { ipAddress: '127.0.0.1' };
      await NukeEngine.setupOwnerDMS(
        rows[0].id,
        { passphrase: 'a-phrase', heartbeat_interval_seconds: 7 * 86400 },
        own
      );
      assert.deepStrictEqual(await told(), ['owner: erase-set 1']);
      await NukeEngine.turnOffOwnerDMS(rows[0].id, own);
      assert.deepStrictEqual(await told(), ['owner: erase-off 1']);
    } finally {
      await pool.query("DELETE FROM dead_man_switch WHERE switch_tier = 'owner_global'");
    }
  });

  it('forgets a browser that is gone, and remembers one that could not be reached', async () => {
    const id = await turnOn('admin');
    outcome = 'failed';
    assert.deepStrictEqual((await call('admin', 'post', `/browser/${id}/trial`)).body, { outcome: 'failed' });
    assert.ok((await call('admin', 'get', '')).body.browsers[0].failed_at);
    outcome = 'gone';
    await call('admin', 'post', `/browser/${id}/trial`);
    assert.deepStrictEqual((await call('admin', 'get', '')).body.browsers, []);
  });

  it('gives a browser to whoever turned it on last', async () => {
    const subscription = newBrowser('shared');
    for (const who of ['admin', 'owner']) {
      assert.strictEqual(
        (await call(who, 'put', '/browser', { subscription, label: 'Firefox', language: 'en' })).status,
        200
      );
    }
    assert.deepStrictEqual((await call('admin', 'get', '')).body.browsers, []);
    assert.strictEqual((await call('owner', 'get', '')).body.browsers.length, 1);
  });
});
