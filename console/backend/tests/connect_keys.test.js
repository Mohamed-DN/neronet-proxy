// Keys for other programs (ADR 0084): what a key opens and what it never opens, whose it is, and every way it ends.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const request = require('supertest');
const REGISTRATION_TOKEN = crypto.randomBytes(24).toString('hex');
process.env.SOVEREIGN_REGISTRATION_TOKEN = REGISTRATION_TOKEN;
const { setupTestDatabase } = require('./helpers/db');
const { nodeKey, register } = require('./helpers/nodeEnrolment');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { settleAuditWrites } = require('../utils/audit');
const { closeValkey } = require('../db/valkey');
const { createApp } = require('../server');
const AlertService = require('../services/AlertService');
const ConnectKeys = require('../services/ConnectKeys');
const ConnectWake = require('../services/ConnectWake');
const MemberStanding = require('../services/MemberStanding');
const OrgService = require('../services/OrgService');
const { CryptoShreddingService } = require('../services/CryptoShreddingService');
const TotpService = require('../services/TotpService');

const ORG = 'org-key';
const OTHER = 'org-key-other';
const PASSWORD = 'Correct horse battery 1';
const ALL = ['devices', 'services', 'alerts'];

describe('keys for other programs', () => {
  let db;
  let pool;
  let app;
  const as = {};
  const people = {};

  /** As a program behind the proxy asks. */
  const ask = (key, what, { method = 'get', scheme = 'https' } = {}) =>
    request(app)
      [method](`/api/connect/v1/${what}`)
      .set('X-Forwarded-Proto', scheme)
      .set('Authorization', `Bearer ${key}`);

  const make = (fields = {}, who = 'admin') =>
    request(app)
      .post('/api/connect-keys')
      .set(as[who])
      .send({ name: 'Casa', can: ALL, current_password: PASSWORD, ...fields });

  async function person(name, org, role, platformRole = 'user') {
    const id = `usr-key-${name}`;
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $2, $1, $3, $4, $5)`,
      [id, `key-${name}`, await bcrypt.hash(PASSWORD, 4), platformRole, org]
    );
    await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
      `mem-${id}`,
      id,
      org,
      role
    ]);
    const claims = { sub: id, id, username: `key-${name}`, role: platformRole, organization_id: org };
    as[name] = { Authorization: `Bearer ${await issueConsoleTestToken(claims)}` };
    people[name] = claims;
    return id;
  }

  async function device(
    name,
    n,
    { org = ORG, compartment = null, role = 'CLIENT_ORIGIN', hold = null, heard = 5 } = {}
  ) {
    await pool.query(
      `INSERT INTO nodes (id, organization_id, name, overlay_ipv4, overlay_ipv6, public_key, role, user_id, compartment_id,
                          admission_hold, last_heartbeat, lan_networks, node_capabilities)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'usr-key-owner', $8, $9, NOW() - make_interval(secs => $10),
               '{192.168.7.0/24}', '{lan-share-v1,lan-wake-v1,lan-wake-now-v1}')`,
      [
        `node-key-${name}`,
        org,
        name,
        `100.64.84.${n}`,
        `fd00:84::${n}`,
        `KeyKey-${name}`,
        role,
        compartment,
        hold,
        heard
      ]
    );
    return `node-key-${name}`;
  }

  async function service(name, node, port, { org = ORG, host = null, wake = false, state = null } = {}) {
    await pool.query(
      `INSERT INTO services (id, organization_id, node_id, name, kind, protocol, port, lan_host, lan_port, wake, lan_state,
                             lan_wakes, dns_label)
       VALUES ($1, $2, $3, $4, 'web', 'TCP', $5, $6, $7, $8, $9, $8, $10)`,
      [`svc-key-${name}`, org, node, name, port, host, host ? 445 : null, wake, state, `key-${name.toLowerCase()}`]
    );
    return `svc-key-${name}`;
  }

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    for (const org of [ORG, OTHER]) {
      await pool.query(`INSERT INTO organizations (id, name, slug, default_policy) VALUES ($1, $1, $1, 'open')`, [org]);
    }
    await person('owner', ORG, 'owner');
    await person('admin', ORG, 'admin');
    await person('member', ORG, 'member');
    await person('auditor', ORG, 'auditor');
    await person('stranger', OTHER, 'admin');
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, is_hidden)
       VALUES ('cmp-key-hidden', $1, 'hidden', 'hidden', TRUE)`,
      [ORG]
    );
    await device('NAS', 1, { role: 'EXIT_BRIDGE' });
    await device('Phone', 2, { heard: 3600 });
    await device('Secret', 3, { compartment: 'cmp-key-hidden', role: 'EXIT_BRIDGE' });
    await device('Waiting', 4, { hold: 'pending_approval' });
    await device('Foreign', 5, { org: OTHER });
    await service('Files', 'node-key-NAS', 445, { host: '192.168.7.20', wake: true, state: 'answers' });
    await service('Printer', 'node-key-NAS', 631, { host: '192.168.7.21', state: 'no_answer' });
    await service('Photos', 'node-key-NAS', 2283);
    await service('Hidden', 'node-key-Secret', 446, { host: '192.168.7.22', wake: true, state: 'answers' });
    await service('Elsewhere', 'node-key-Foreign', 445, { org: OTHER, host: '192.168.7.20', wake: true });
  });

  after(async () => {
    await settleAuditWrites();
    await closeValkey();
    await db.cleanup();
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM connect_keys');
  });

  it('is made by who runs the organisation, with their password, and shown once', async () => {
    for (const who of ['member', 'auditor']) assert.strictEqual((await make({}, who)).status, 403, who);
    for (const [fields, code] of [
      [{ current_password: undefined }, 'own_password_needed'],
      [{ current_password: 'wrong' }, 'own_password_wrong'],
      [{ can: [] }, 'invalid_request'],
      [{ can: ['everything'] }, 'invalid_request'],
      [{ can: 'devices' }, 'invalid_request'],
      [{ days: 366 }, 'invalid_request'],
      [{ days: 0 }, 'invalid_request'],
      [{ name: ' ' }, 'invalid_name'],
      [{ can: ['wake'] }, 'invalid_request'],
      [{ wake_service_id: 'svc-key-Files' }, 'invalid_request'],
      [{ can: ['wake'], wake_service_id: 'svc-key-Photos' }, 'cannot_be_woken'],
      [{ can: ['wake'], wake_service_id: 'svc-key-Elsewhere' }, 'cannot_be_woken'],
      [{ can: ['wake'], wake_service_id: 'svc-key-Hidden' }, 'cannot_be_woken']
    ]) {
      const res = await make(fields);
      assert.deepStrictEqual([res.status, res.body.code], [400, code], JSON.stringify(fields));
    }

    const made = await make();
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    assert.match(made.body.key.key, /^nnk_[A-Za-z0-9_-]{43}$/);
    const days = (new Date(made.body.key.expires_at) - Date.now()) / 86_400_000;
    assert.ok(days > 89.9 && days <= 90.1, `ends after ${days} days`);
    assert.strictEqual((await make({ name: 'casa' })).body.code, 'name_in_use');

    const page = await request(app).get('/api/connect-keys').set(as.admin);
    assert.strictEqual(page.status, 200);
    assert.deepStrictEqual(
      page.body.keys.map(({ name, can, made_by, last_used_on, ended_at }) => [
        name,
        can,
        made_by,
        last_used_on,
        ended_at
      ]),
      [['Casa', ALL, 'key-admin', null, null]]
    );
    await settleAuditWrites();
    const kept = JSON.stringify([
      page.body,
      (await pool.query('SELECT * FROM connect_keys')).rows,
      (await pool.query('SELECT * FROM audit_events')).rows
    ]);
    assert.ok(!kept.includes(made.body.key.key.slice(4, 14)), 'a part of the key is kept somewhere');
    assert.strictEqual((await request(app).get('/api/connect-keys').set(as.member)).status, 403);
    assert.deepStrictEqual((await request(app).get('/api/connect-keys').set(as.stranger)).body.keys, []);
  });

  it('asks for the second factor of who has one', async () => {
    const id = await person('careful', ORG, 'admin');
    const setup = await request(app).post('/api/auth/mfa/setup').set(as.careful).send({ current_password: PASSWORD });
    assert.strictEqual(setup.status, 200, JSON.stringify(setup.body));
    const secret = setup.body.secret;
    const code = (n) => TotpService.generateTotp(secret, { time: Date.now() + n * 30_000 });
    const on = await request(app)
      .post('/api/auth/mfa/verify')
      .set(as.careful)
      .send({ code: code(0) });
    assert.strictEqual(on.status, 200, JSON.stringify(on.body));
    as.careful = { Authorization: `Bearer ${await issueConsoleTestToken(people.careful)}` };

    assert.strictEqual((await make({}, 'careful')).body.code, 'second_factor_required');
    assert.strictEqual((await make({ totp_code: '000000' }, 'careful')).body.code, 'second_factor_invalid');
    assert.strictEqual((await pool.query('SELECT 1 FROM connect_keys')).rowCount, 0);
    const made = await make({ totp_code: code(1) }, 'careful');
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    await settleAuditWrites();
    const { rows } = await pool.query(
      "SELECT message FROM audit_events WHERE actor_user_id = $1 AND event_type = 'CONNECT_KEY_REJECTED'",
      [id]
    );
    assert.strictEqual(rows.length, 1);
  });

  it('reads what it was made for, of its own organisation, and nothing hidden', async () => {
    const { key } = (await make({ can: ['devices'] })).body.key;
    const devices = await ask(key, 'devices');
    assert.strictEqual(devices.status, 200);
    // The contract with programs we do not write: these fields stay, with these names.
    assert.deepStrictEqual(devices.body, {
      devices: [
        { id: 'node-key-NAS', name: 'NAS', kind: 'exit', connected: true },
        { id: 'node-key-Phone', name: 'Phone', kind: 'device', connected: false }
      ]
    });
    assert.strictEqual(devices.headers['cache-control'], 'no-store');
    assert.strictEqual(devices.headers['x-content-type-options'], 'nosniff');
    for (const [what, method] of [
      ['services', 'get'],
      ['alerts', 'get'],
      ['wake', 'post']
    ]) {
      const res = await ask(key, what, { method });
      assert.deepStrictEqual([res.status, res.body.code], [403, 'not_for_this_key'], what);
    }

    const other = (await make({ name: 'Two', can: ['services'] })).body.key.key;
    assert.deepStrictEqual((await ask(other, 'services')).body, {
      services: [
        { id: 'svc-key-Files', name: 'Files', answers: true },
        { id: 'svc-key-Photos', name: 'Photos', answers: null },
        { id: 'svc-key-Printer', name: 'Printer', answers: false }
      ]
    });
    const { rows } = await pool.query('SELECT last_used_on = CURRENT_DATE AS today FROM connect_keys');
    assert.deepStrictEqual(rows, [{ today: true }, { today: true }]);

    // What becomes hidden later is gone from the next answer.
    await pool.query("UPDATE nodes SET compartment_id = 'cmp-key-hidden' WHERE id = 'node-key-NAS'");
    try {
      assert.deepStrictEqual((await ask(other, 'services')).body, { services: [] });
      assert.deepStrictEqual(
        (await ask(key, 'devices')).body.devices.map((d) => d.name),
        ['Phone']
      );
    } finally {
      await pool.query("UPDATE nodes SET compartment_id = NULL WHERE id = 'node-key-NAS'");
    }
  });

  it('tells of alerts about devices, services, disks and backups, and of no others', async (t) => {
    t.mock.method(AlertService, 'silenceIsKnown', async () => true);
    const { key } = (await make({ can: ['alerts'] })).body.key;
    assert.deepStrictEqual((await ask(key, 'alerts')).body, { alerts: [] });

    const since = '2026-12-20T10:00:00.000Z';
    const seconds = Date.parse(since) / 1000; // as NeroFS and the device send it
    const open = (...codes) =>
      JSON.stringify(
        codes.map(([code, severity]) => ({
          code,
          subject: `about ${code}`,
          severity,
          since: seconds,
          detail: 'private words'
        }))
      );
    await pool.query(
      `INSERT INTO storage_servers (node_id, server, heard_at, open) VALUES ('node-key-NAS', 'srv-1', NOW(), $1),
              ('node-key-Secret', 'srv-2', NOW(), $2), ('node-key-Waiting', 'srv-3', NOW(), $2)`,
      [open(['disk-full', 'urgent'], ['backup-late', 'warning'], ['disk-low', 'notice']), open(['disk-full', 'urgent'])]
    );
    // A person and a sign-in: open alerts for the console, and nothing for a program.
    await pool.query("UPDATE users SET authority_since = NOW() WHERE id = 'usr-key-owner'");
    await pool.query(
      "UPDATE nodes SET last_heartbeat = NOW() - INTERVAL '20 minutes' WHERE id IN ('node-key-NAS', 'node-key-Secret')"
    );
    try {
      const { alerts } = (await ask(key, 'alerts')).body;
      const nas = { type: 'device', id: 'node-key-NAS', name: 'NAS' };
      assert.deepStrictEqual(
        alerts.map(({ kind, about }) => [kind, about]),
        [
          ['devices', nas],
          ['disks', nas],
          ['backups', nas]
        ]
      );
      for (const alert of alerts) {
        assert.deepStrictEqual(Object.keys(alert), ['id', 'kind', 'since', 'about']);
        assert.match(alert.id, /^alert-[0-9a-f]{24}$/);
        assert.strictEqual(alert.since, new Date(alert.since).toISOString(), 'one form of time');
      }
      assert.strictEqual(alerts[1].since, since);
      const again = (await ask(key, 'alerts')).body.alerts;
      assert.deepStrictEqual(again, alerts, 'the ids stay');
    } finally {
      await pool.query('DELETE FROM storage_servers');
      await pool.query("UPDATE nodes SET last_heartbeat = NOW() WHERE id IN ('node-key-NAS', 'node-key-Secret')");
    }
  });

  it('wakes the one computer it names, through the device beside it', async () => {
    const { key, id } = (await make({ can: ['wake'], wake_service_id: 'svc-key-Files' })).body.key;
    const NODE = {
      id: 'node-key-NAS',
      node_capabilities: ['lan-share-v1', 'lan-wake-v1', 'lan-wake-now-v1']
    };
    assert.deepStrictEqual(await ConnectWake.askedOf(NODE), []);
    const asked = await ask(key, 'wake', { method: 'post' });
    assert.deepStrictEqual([asked.status, asked.body], [202, { asked: true }]);
    assert.deepStrictEqual(await ConnectWake.askedOf({ ...NODE, id: 'node-key-Secret' }), [], 'another device');
    assert.deepStrictEqual(await ConnectWake.askedOf({ ...NODE, node_capabilities: ['lan-wake-v1'] }), []);
    assert.deepStrictEqual(await ConnectWake.askedOf(NODE), [445]);
    assert.deepStrictEqual(await ConnectWake.askedOf(NODE), [], 'told twice');

    await ask(key, 'wake', { method: 'post' });
    await pool.query("UPDATE connect_keys SET wake_asked_at = NOW() - INTERVAL '5 minutes'");
    assert.deepStrictEqual(await ConnectWake.askedOf(NODE), [], 'nobody waits for it any more');

    await settleAuditWrites();
    const { rows } = await pool.query("SELECT target_id FROM audit_events WHERE event_type = 'CONNECT_KEY_WAKE'");
    assert.deepStrictEqual(rows, [{ target_id: id }, { target_id: id }]);

    const answer = async () => {
      const res = await ask(key, 'wake', { method: 'post' });
      return [res.status, res.body.code];
    };
    await pool.query("UPDATE nodes SET last_heartbeat = NOW() - INTERVAL '1 hour' WHERE id = 'node-key-NAS'");
    assert.deepStrictEqual(await answer(), [409, 'cannot_wake_now']);
    // Hidden, turned off, or of another organisation: like one that never was.
    await pool.query("UPDATE nodes SET compartment_id = 'cmp-key-hidden' WHERE id = 'node-key-NAS'");
    assert.deepStrictEqual(await answer(), [404, 'no_such_computer']);
    await pool.query("UPDATE nodes SET compartment_id = NULL, last_heartbeat = NOW() WHERE id = 'node-key-NAS'");
    await pool.query("UPDATE services SET wake = FALSE WHERE id = 'svc-key-Files'");
    assert.deepStrictEqual(await answer(), [404, 'no_such_computer']);
    await pool.query("UPDATE services SET wake = TRUE WHERE id = 'svc-key-Files'");
    await pool.query("UPDATE connect_keys SET wake_service_id = 'svc-key-Elsewhere'");
    assert.deepStrictEqual(await answer(), [404, 'no_such_computer']);
    await pool.query('UPDATE connect_keys SET wake_service_id = NULL');
    assert.deepStrictEqual(await answer(), [404, 'no_such_computer']);
  });

  it('hands the order to a device that enrolled, with its next heartbeat', async (t) => {
    const enrolled = await register(
      app,
      {
        public_key_hex: nodeKey(),
        role: 'CLIENT_ORIGIN',
        capability: { country_code: 'IT', transports: ['udp'], capabilities: ['lan-share-v1', 'lan-wake-now-v1'] }
      },
      { token: REGISTRATION_TOKEN }
    );
    assert.strictEqual(enrolled.status, 200, JSON.stringify(enrolled.body));
    const id = enrolled.body.assigned_node_id;
    const beat = async () => {
      const res = await request(app)
        .post('/v4/control/heartbeat')
        .set('Authorization', `Bearer ${enrolled.body.credential}`)
        .send({ node_id: id });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      return res.body.wake_ports;
    };
    await pool.query(
      `UPDATE nodes SET organization_id = $2, admission_hold = NULL, is_quarantined = FALSE,
              lan_networks = '{192.168.7.0/24}' WHERE id = $1`,
      [id, ORG]
    );
    await beat();
    await service('Attic', id, 447, { host: '192.168.7.23', wake: true, state: 'answers' });
    const { key } = (await make({ can: ['wake'], wake_service_id: 'svc-key-Attic' })).body.key;
    assert.strictEqual(await beat(), undefined);
    assert.strictEqual((await ask(key, 'wake', { method: 'post' })).status, 202);
    assert.deepStrictEqual(await beat(), [447]);
    assert.strictEqual(await beat(), undefined, 'told twice');

    // A failure here costs the device nothing but this order.
    const broken = t.mock.method(ConnectWake, 'askedOf', async () => Promise.reject(new Error('no')));
    assert.strictEqual(await beat(), undefined);
    assert.strictEqual(broken.mock.callCount(), 1);
  });

  it('gives one answer for every key that does not work, and none over http', async () => {
    const { key, id } = (await make()).body.key;
    assert.strictEqual((await ask(key, 'devices')).status, 200);
    const clear = await ask(key, 'devices', { scheme: 'http' });
    assert.deepStrictEqual([clear.status, clear.body.code, clear.headers.location], [403, 'https_needed', undefined]);

    const unknown = await ask(`nnk_${'A'.repeat(43)}`, 'devices');
    assert.strictEqual(unknown.status, 401);
    const same = async (what, wrong = key) => {
      const res = await ask(wrong, 'devices');
      assert.deepStrictEqual([res.status, res.body], [401, unknown.body], what);
    };
    await same('no key', '');
    await same('no form of a key', 'nnk_short');
    await pool.query(
      "UPDATE connect_keys SET created_at = NOW() - INTERVAL '91 days', expires_at = NOW() - INTERVAL '1 second'"
    );
    await same('too old');
    await pool.query("UPDATE connect_keys SET created_at = NOW(), expires_at = NOW() + INTERVAL '1 day'");
    assert.strictEqual((await ask(key, 'devices')).status, 200);
    const gone = await request(app).delete(`/api/connect-keys/${id}`).set(as.stranger);
    assert.strictEqual(gone.status, 404, 'ended from another organisation');
    assert.strictEqual((await request(app).delete(`/api/connect-keys/${id}`).set(as.admin)).status, 200);
    await same('ended');
    assert.strictEqual((await request(app).delete(`/api/connect-keys/${id}`).set(as.admin)).status, 404);
    const [shown] = (await request(app).get('/api/connect-keys').set(as.admin)).body.keys;
    assert.strictEqual(shown.ended_why, 'person');
  });

  it('is no session: no route of the console, of the nodes or of the portal takes it', async () => {
    const { key } = (await make({ can: [...ALL, 'wake'], wake_service_id: 'svc-key-Files' })).body.key;
    const own = '/api/connect';
    const routes = [];
    const walk = (stack, prefix) => {
      for (const layer of stack) {
        const at = layer.regexp.fast_slash
          ? ''
          : layer.regexp.source
              .replace('\\/?(?=\\/|$)', '')
              .replace(/\\\/\?\$$|\$$/, '')
              .replace(/^\^/, '')
              .replace(/\(\?:\\?\/?\(\[\^\\?\/\]\+\?\)\)|\\\/\(\?:\(\[\^\\\/\]\+\?\)\)|\(\?:\(\[\^\/\]\+\?\)\)/g, '/x1')
              .replaceAll('\\/', '/');
        if (layer.route) {
          for (const method of Object.keys(layer.route.methods)) {
            routes.push([method, prefix + String(layer.route.path).replace(/:[A-Za-z_]+(\([^)]*\))?/g, 'x1')]);
          }
        } else if (layer.name === 'router') walk(layer.handle.stack, prefix + at);
      }
    };
    walk(app._router.stack, '');
    assert.ok(routes.length > 250, `only ${routes.length} routes found`);
    const before = (await settleAuditWrites(), await pool.query('SELECT COUNT(*)::int AS n FROM audit_events')).rows[0]
      .n;
    // These answer anybody, with a key or without one: whoever has no account yet, or no session.
    const answered = new Set();
    for (const [method, url] of routes) {
      if (url.startsWith(own) || method === '_all') continue;
      const send = (auth) => {
        const req = request(app)
          [method](url)
          .set('X-Forwarded-Proto', 'https')
          .send(method === 'get' ? undefined : {});
        return auth ? req.set('Authorization', `Bearer ${key}`) : req;
      };
      const [plain, keyed] = [await send(false), await send(true)];
      if (keyed.status === 401) continue;
      assert.strictEqual(keyed.status, plain.status, `${method} ${url} answers a key otherwise than nobody`);
      answered.add(`${method} ${url}`);
    }
    assert.ok(
      ![...answered].some((r) => /\/me|\/api\/nodes|\/api\/devices|\/api\/connect-keys/.test(r)),
      [...answered].join('\n')
    );
    await settleAuditWrites();
    const { rows } = await pool.query(
      'SELECT event_type, actor_user_id FROM audit_events ORDER BY created_at DESC, id LIMIT GREATEST(0, (SELECT COUNT(*) FROM audit_events) - $1)',
      [before]
    );
    assert.deepStrictEqual(
      rows.filter((r) => r.actor_user_id !== null),
      [],
      'a key counted as a try of somebody'
    );
    for (const url of [
      '/api/connect/v1/nodes',
      '/api/connect/v1',
      '/api/connect/v1/devices/x1',
      '/api/connect/v2/devices'
    ]) {
      const res = await request(app).get(url).set('X-Forwarded-Proto', 'https').set('Authorization', `Bearer ${key}`);
      assert.strictEqual(res.status, 404, url);
    }
    // And a session opens nothing here.
    const session = await request(app).get('/api/connect/v1/devices').set('X-Forwarded-Proto', 'https').set(as.owner);
    assert.strictEqual(session.status, 401);
  });

  it('has no cookies and tells no page of another site anything', async () => {
    const { key } = (await make()).body.key;
    const res = await ask(key, 'devices').set('Origin', 'http://localhost:5173');
    assert.strictEqual(res.headers['access-control-allow-origin'], undefined);
    assert.strictEqual(res.headers['set-cookie'], undefined);
  });

  it('ends with who made it, whoever takes them away, and stays ended', async () => {
    const works = async (key) => (await ask(key, 'devices')).status === 200;
    const owner = people.owner;

    await person('demoted', ORG, 'admin');
    const first = (await make({ name: 'Demoted' }, 'demoted')).body.key.key;
    const role = await request(app)
      .put(`/api/organizations/${ORG}/members/usr-key-demoted`)
      .set(as.owner)
      .send({ role: 'member' });
    assert.deepStrictEqual([role.status, role.body.ended_keys], [200, ['Demoted']]);
    assert.strictEqual(await works(first), false);
    await OrgService.updateMemberRole(ORG, 'usr-key-demoted', 'admin', owner);
    assert.strictEqual(await works(first), false, 'came back with the role');

    await person('blocked', ORG, 'admin');
    const second = (await make({ name: 'Blocked' }, 'blocked')).body.key.key;
    const blocked = await MemberStanding.block(ORG, 'usr-key-blocked', owner);
    assert.deepStrictEqual(blocked.ended_keys, ['Blocked']);
    assert.strictEqual(await works(second), false);
    await MemberStanding.unblock(ORG, 'usr-key-blocked', owner);
    assert.strictEqual(await works(second), false, 'came back with the person');

    await person('removed', ORG, 'admin');
    const third = (await make({ name: 'Removed' }, 'removed')).body.key.key;
    const removed = await OrgService.removeMember(ORG, 'usr-key-removed', owner);
    assert.deepStrictEqual(removed.ended_keys, ['Removed']);
    assert.strictEqual(await works(third), false);

    // A writer that knows nothing of keys.
    await person('deleted', ORG, 'admin');
    const fourth = (await make({ name: 'Deleted' }, 'deleted')).body.key.key;
    assert.strictEqual(await works(fourth), true);
    await pool.query("DELETE FROM users WHERE id = 'usr-key-deleted'");
    assert.strictEqual(await works(fourth), false);

    // And if nothing had ended it, the maker is looked at each time.
    await pool.query('UPDATE connect_keys SET ended_at = NULL, ended_why = NULL');
    assert.strictEqual(await works(third), false);
    assert.strictEqual(await works(fourth), false);
    assert.strictEqual(await works(second), true, 'the check reads the present state');

    const { rows } = await pool.query(
      "SELECT ended_keys FROM (SELECT metadata_json::jsonb->'ended_keys' AS ended_keys FROM audit_events WHERE event_type IN ('ACCOUNT_BLOCK', 'ORG_MEMBER_REMOVE', 'ORG_MEMBER_ROLE_CHANGE')) a WHERE ended_keys <> '[]'"
    );
    assert.strictEqual(rows.length, 3);
  });

  it('is one of twenty at most', async () => {
    await pool.query(
      `INSERT INTO connect_keys (id, organization_id, name, key_hash, can, created_by, expires_at)
       SELECT 'cnk-' || n, $1, 'key ' || n, lpad(n::text, 64, '0'), '{devices}', 'usr-key-admin', NOW() + INTERVAL '1 day'
         FROM generate_series(1, 20) n`,
      [ORG]
    );
    assert.strictEqual((await make()).body.code, 'too_many_keys');
    assert.strictEqual((await make({}, 'stranger')).status, 201, 'counted with those of another organisation');
    await pool.query("UPDATE connect_keys SET ended_at = NOW(), ended_why = 'person' WHERE id = 'cnk-1'");
    assert.strictEqual((await make()).status, 201);
  });

  it('is told of before it ends by itself', async () => {
    await make({ days: 90 });
    const told = async () =>
      (await pool.query(AlertService.OPEN, [false, []])).rows
        .filter((r) => r.kind === 'key-ends')
        .map((r) => r.organization_id);
    assert.deepStrictEqual(await told(), []);
    await pool.query(
      "UPDATE connect_keys SET created_at = NOW() - INTERVAL '77 days', expires_at = NOW() + INTERVAL '13 days'"
    );
    assert.deepStrictEqual(await told(), [ORG]);
    // One for a week does not ring from its first day.
    await pool.query("UPDATE connect_keys SET created_at = NOW(), expires_at = NOW() + INTERVAL '7 days'");
    assert.deepStrictEqual(await told(), []);
    await pool.query(
      "UPDATE connect_keys SET created_at = NOW() - INTERVAL '6 days', expires_at = NOW() + INTERVAL '1 day'"
    );
    assert.deepStrictEqual(await told(), [ORG]);
    await pool.query("UPDATE connect_keys SET ended_at = NOW(), ended_why = 'person'");
    assert.deepStrictEqual(await told(), []);
  });

  it('ends when the shared sign-in says no to who made it, unless that is an owner', async () => {
    await pool.query(
      `INSERT INTO organization_oidc_configs (id, organization_id, issuer_url, client_id, client_secret, enabled, strict,
         signing_keys, redirect_uri)
       VALUES ('oidc-keys', $1, 'https://id.example', 'n', 'x', TRUE, TRUE, '[]', 'https://nn.example/oidc/callback')`,
      [ORG]
    );
    const maker = people.admin.id;
    const role = (to) =>
      pool.query('UPDATE memberships SET role = $3 WHERE user_id = $1 AND organization_id = $2', [maker, ORG, to]);
    const refused = async (to, value) => {
      await role(to);
      await pool.query('DELETE FROM connect_keys');
      const { key } = (await make()).body.key;
      await pool.query(
        `UPDATE users SET oidc_idp_id = 'oidc-keys', oidc_sub = 'maker', provider_refused_at = ${value} WHERE id = $1`,
        [maker]
      );
      const { status } = await ask(key, 'devices');
      await pool.query(
        'UPDATE users SET oidc_idp_id = NULL, oidc_sub = NULL, provider_refused_at = NULL WHERE id = $1',
        [maker]
      );
      return [status, (await ask(key, 'devices')).status];
    };
    assert.deepStrictEqual(await refused('admin', 'NOW()'), [401, 401], 'and it stays ended');
    assert.deepStrictEqual(await refused('admin', 'NULL'), [200, 200]);
    assert.deepStrictEqual(await refused('owner', 'NOW()'), [200, 200]);
  });

  it('does not come back with a backup', async (t) => {
    const { key } = (await make()).body.key;
    const share = path.join(__dirname, '../../../docker/backup');
    const { host, port, user, password, database } = pool.options.connectionString
      ? Object.fromEntries(
          Object.entries({ host: 'hostname', port: 'port', user: 'username', password: 'password' })
            .map(([to, from]) => [to, decodeURIComponent(new URL(pool.options.connectionString)[from])])
            .concat([['database', new URL(pool.options.connectionString).pathname.slice(1)]])
        )
      : pool.options;
    const settle = (...args) =>
      execFileSync('sh', [path.join(share, 'neronet-backup.sh'), 'settle-db', ...args], {
        stdio: 'pipe',
        env: {
          PATH: process.env.PATH,
          NERONET_BACKUP_SHARE: share,
          PGHOST: host,
          PGPORT: String(port),
          PGUSER: user,
          PGPASSWORD: password,
          PGDATABASE: database
        }
      });
    try {
      settle();
    } catch (err) {
      if (/not found/.test(String(err.stderr))) return t.skip('no psql here');
      throw err;
    }
    assert.strictEqual((await ask(key, 'devices')).status, 200, 'a server that was only off keeps its keys');
    settle('--restored');
    assert.strictEqual((await ask(key, 'devices')).status, 401);
    const [shown] = await ConnectKeys.list(ORG, { seesHidden: false });
    assert.strictEqual(shown.ended_why, 'restore');
  });

  it('is in no log, whoever writes it there', async (t) => {
    const { key } = (await make()).body.key;
    const lines = [];
    const saved = [process.env.LOG_FORMAT, process.env.DEBUG];
    process.env.DEBUG = '1';
    for (const to of ['log', 'warn', 'error']) t.mock.method(console, to, (...args) => lines.push(args.join(' ')));
    try {
      for (const format of ['text', 'json']) {
        process.env.LOG_FORMAT = format;
        t.mock.method(ConnectKeys, 'find', async () => {
          throw new Error(`lost with ${key}`);
        });
        const res = await request(app)
          .get(`/api/connect/v1/devices?key=${key}`)
          .set('X-Forwarded-Proto', 'https')
          .set('Authorization', `Bearer ${key}`);
        assert.strictEqual(res.status, 500);
        assert.ok(!JSON.stringify(res.body).includes(key));
        require('../utils/logger').warn('headers', { headers: { authorization: `Bearer ${key}` } }, new Error(key));
      }
    } finally {
      [process.env.LOG_FORMAT, process.env.DEBUG] = saved;
      if (saved[0] === undefined) delete process.env.LOG_FORMAT;
      if (saved[1] === undefined) delete process.env.DEBUG;
    }
    assert.ok(
      lines.some((l) => l.includes('nnk_[removed]')),
      lines.join('\n')
    );
    assert.ok(!lines.join('\n').includes(key.slice(4)), 'the key is in a log');
  });

  it('is erased with its organisation', async () => {
    await make({}, 'stranger');
    await make();
    await CryptoShreddingService.executeOrgShred(OTHER, { initiatorId: 'usr-key-owner', approverId: 'usr-key-owner' });
    const { rows } = await pool.query('SELECT organization_id FROM connect_keys');
    assert.deepStrictEqual(rows, [{ organization_id: ORG }]);
  });
});
