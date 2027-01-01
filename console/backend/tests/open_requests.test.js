// A member asks for something no page of theirs lists (ADR 0053): in their own words, without learning what there is.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { settleAuditWrites } = require('../utils/audit');
const { createApp } = require('../server');
const PrivacyService = require('../services/PrivacyService');

const ORG = 'org-orq';
const OTHER = 'org-orq-other';

describe('a request for something not listed', () => {
  let db;
  let pool;
  let app;
  const as = {};

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    for (const id of [ORG, OTHER]) {
      await pool.query(`INSERT INTO organizations (id, name, slug, default_policy) VALUES ($1, $1, $1, 'deny')`, [id]);
    }
    for (const [name, org, role] of [
      ['admin', ORG, 'admin'],
      ['auditor', ORG, 'auditor'],
      ['anna', ORG, 'member'],
      ['bruno', ORG, 'member'],
      ['stranger', OTHER, 'admin']
    ]) {
      const id = `usr-orq-${name}`;
      const platformRole = role === 'admin' ? 'admin' : 'user';
      await pool.query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $2, $1, 'x', $3, $4)`,
        [id, `orq-${name}`, platformRole, org]
      );
      await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
        `mem-${id}`,
        id,
        org,
        role
      ]);
      const claims = { sub: id, id, username: name, role: platformRole, organization_id: org };
      as[name] = { Authorization: `Bearer ${await issueConsoleTestToken(claims)}` };
    }
    await pool.query(
      `INSERT INTO nodes (id, name, overlay_ipv4, overlay_ipv6, public_key, role, organization_id, user_id, last_heartbeat)
       VALUES ('orq-nas', 'nas', '100.64.60.1', 'fd00:60::1', 'orq-nas-key', 'CLIENT_ORIGIN', $1, 'usr-orq-admin', NOW())`,
      [ORG]
    );
  });

  let service;
  beforeEach(async () => {
    await pool.query('DELETE FROM open_requests');
    await pool.query('DELETE FROM services WHERE organization_id = $1', [ORG]);
    const made = await send(
      'post',
      '',
      { node_id: 'orq-nas', name: 'Proxmox', kind: 'web_secure', port: 8006 },
      'admin'
    );
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    service = made.body.service.id;
  });

  after(async () => {
    await settleAuditWrites();
    await db.cleanup();
  });

  const send = (method, path, body, who) => request(app)[method](`/api/services${path}`).set(as[who]).send(body);
  const ask = (body, who = 'anna') => send('post', '/open-requests', body, who);
  const mine = async (who = 'anna') => (await send('get', '/open-requests/mine', undefined, who)).body.request;
  const waiting = async (who = 'admin') => (await send('get', '/open-requests', undefined, who)).body.requests;
  const give = (answers, id, who = 'admin') =>
    send('post', `/${service}/access`, { subject: 'user', id, minutes: 60, answers }, who);

  it('answers the same whether the network has it or not', async () => {
    const there = await ask({ wanted: 'Proxmox' });
    const missing = await ask({ wanted: 'Nothing like it' }, 'bruno');
    assert.deepStrictEqual([there.status, missing.status], [201, 201]);
    assert.deepStrictEqual(Object.keys(there.body.request), Object.keys(missing.body.request));
    assert.deepStrictEqual((await send('get', '/mine', undefined, 'anna')).body.services, []);
  });

  it('keeps the words out of the record, and takes out what would turn or hide them', async () => {
    const { body } = await ask({ wanted: 'Pro\u202exmo\u200bx', reason: '\u2066To help\u2069' });
    assert.deepStrictEqual([body.request.wanted, (await waiting())[0].reason], ['Proxmox', 'To help']);
    assert.strictEqual((await ask({ wanted: '\u202e' }, 'bruno')).status, 400);
    const { rows } = await pool.query("SELECT * FROM audit_events WHERE event_type = 'SERVICE_ACCESS_ASKED'");
    assert.ok(JSON.stringify(rows).includes(body.request.id));
    assert.ok(!/Proxmox/.test(JSON.stringify(rows)));
  });

  it('is read by who runs this network, and by nobody else', async () => {
    await ask({ wanted: '<b>Proxmox</b>', reason: 'To help' });
    const rows = await waiting();
    assert.deepStrictEqual(
      rows.map((r) => [r.username, r.wanted, r.reason]),
      [['orq-anna', '<b>Proxmox</b>', 'To help']]
    );
    assert.strictEqual((await waiting('auditor')).length, 1);
    assert.deepStrictEqual(await waiting('stranger'), []);
    assert.strictEqual((await send('get', '/open-requests', undefined, 'bruno')).status, 403);
    assert.strictEqual(await mine('bruno'), null);
    for (const [who, status] of [
      ['anna', 403],
      ['auditor', 403],
      ['stranger', 404]
    ]) {
      assert.strictEqual((await send('post', `/open-requests/${rows[0].id}/deny`, {}, who)).status, status, who);
    }
    assert.strictEqual((await mine()).status, 'pending');
  });

  it('is answered by an access to a service, together or not at all', async () => {
    await ask({ wanted: 'Proxmox' });
    const [{ id }] = await waiting();
    const granted = async () =>
      (await pool.query('SELECT user_id FROM service_grants WHERE service_id = $1', [service])).rows.map(
        (r) => r.user_id
      );
    // For somebody else, or for one that does not wait, nobody is let in.
    assert.strictEqual((await give(id, 'usr-orq-bruno')).status, 404);
    assert.strictEqual((await give('orq-none', 'usr-orq-anna')).status, 404);
    assert.strictEqual(
      (await send('post', `/${service}/access`, { subject: 'everyone', minutes: 60, answers: id }, 'admin')).status,
      400
    );
    assert.deepStrictEqual(await granted(), []);
    assert.strictEqual((await give(id, 'usr-orq-anna')).status, 201);
    assert.deepStrictEqual(await granted(), ['usr-orq-anna']);
    assert.deepStrictEqual(await waiting(), []);
    assert.strictEqual(await mine(), null);
  });

  it('is answered by a new service too, together or not at all', async () => {
    await ask({ wanted: 'Camera' });
    const [{ id }] = await waiting();
    const open = (answers) =>
      send(
        'post',
        '',
        {
          node_id: 'orq-nas',
          name: 'Camera',
          kind: 'web',
          port: 8081,
          access: [{ subject: 'user', id: 'usr-orq-anna', minutes: 60, answers }]
        },
        'admin'
      );
    assert.strictEqual((await open('orq-none')).status, 404);
    assert.strictEqual((await pool.query("SELECT 1 FROM services WHERE name = 'Camera'")).rowCount, 0);
    assert.strictEqual((await open(id)).status, 201);
    assert.deepStrictEqual(await waiting(), []);
  });

  it('can be refused, and taken back by who asked', async () => {
    await ask({ wanted: 'Proxmox' });
    const [{ id }] = await waiting();
    assert.strictEqual((await send('post', `/open-requests/${id}/deny`, {}, 'admin')).status, 200);
    assert.strictEqual((await send('post', `/open-requests/${id}/deny`, {}, 'admin')).status, 404);
    assert.strictEqual((await mine()).status, 'denied');
    assert.strictEqual((await ask({ wanted: 'Printer' })).status, 201);
    assert.strictEqual((await send('delete', '/open-requests/mine', undefined, 'bruno')).status, 404);
    assert.strictEqual((await send('delete', '/open-requests/mine', undefined, 'anna')).status, 200);
    assert.strictEqual(await mine(), null);
    assert.deepStrictEqual(await waiting(), []);
  });

  it('waits once for each person, ten times a day at most, and in few words', async () => {
    for (const wanted of [undefined, '', '   ', '!!', 7, 'a'.repeat(101), 'two\nlines', 'a\u0000b']) {
      assert.strictEqual((await ask({ wanted })).status, 400, JSON.stringify(wanted));
    }
    assert.strictEqual((await ask({ wanted: 'Proxmox', reason: 'a'.repeat(301) })).status, 400);
    const both = await Promise.all([ask({ wanted: 'One' }), ask({ wanted: 'Two' })]);
    assert.deepStrictEqual(both.map((r) => r.status).sort(), [201, 409]);
    for (let n = 1; n < 10; n++) {
      assert.strictEqual((await send('delete', '/open-requests/mine', undefined, 'anna')).status, 200);
      assert.strictEqual((await ask({ wanted: 'Again' })).status, 201);
    }
    await send('delete', '/open-requests/mine', undefined, 'anna');
    assert.strictEqual((await ask({ wanted: 'Again' })).body.code, 'too_many_requests');
    assert.strictEqual((await ask({ wanted: 'Hers' }, 'bruno')).status, 201);
  });

  it('tells an administrator which devices would open what the person is given', async () => {
    const of = (id, who = 'admin') => send('get', `/people/${id}`, undefined, who);
    await pool.query(
      `INSERT INTO nodes (id, name, overlay_ipv4, overlay_ipv6, public_key, role, organization_id, user_id, person_user_id, last_heartbeat)
       VALUES ('orq-pc', 'pc', '100.64.60.2', 'fd00:60::2', 'orq-pc-key', 'CLIENT_ORIGIN', $1, 'usr-orq-anna', NULL, NOW())`,
      [ORG]
    );
    const before = (await of('usr-orq-anna')).body;
    assert.deepStrictEqual(before, {
      person: { id: 'usr-orq-anna', name: 'orq-anna', role: 'member' },
      devices: [],
      nobodys: [{ id: 'orq-pc', name: 'pc' }],
      groups: []
    });
    // What an administrator decided, and what somebody else uses, is not offered to be changed by one press.
    const offered = async () => (await of('usr-orq-anna')).body.nobodys.length;
    const set = (person, source) =>
      pool.query("UPDATE nodes SET person_user_id = $1, person_source = $2 WHERE id = 'orq-pc'", [person, source]);
    await set(null, 'assigned');
    assert.strictEqual(await offered(), 0);
    await pool.query("UPDATE users SET status = 'suspended' WHERE id = 'usr-orq-bruno'");
    await set('usr-orq-bruno', 'assigned');
    assert.strictEqual(await offered(), 0);
    await pool.query("UPDATE users SET status = 'active' WHERE id = 'usr-orq-bruno'");
    await set(null, null);
    // Signed in by somebody whose account is off: that device is theirs, not free.
    await pool.query(
      `INSERT INTO app_sessions (id, user_id, organization_id, installation_public_key, signing_public_key, node_id, platform,
                                   device_name, scopes, access_hash, access_expires_at, refresh_hash, refresh_expires_at,
                                   auth_epoch, absolute_expires_at)
         SELECT $1, u.id, $3, md5($1) || md5($1), md5($1) || md5($1), 'orq-pc', 'linux', $1, ARRAY['app:self'], $1 || 'a',
                NOW() + INTERVAL '1 hour', $1 || 'r', NOW() + INTERVAL '1 day', u.console_auth_epoch, NOW() + INTERVAL '30 days'
           FROM users u WHERE u.id = $2`,
      ['orq-app', 'usr-orq-bruno', ORG]
    );
    await pool.query("UPDATE users SET status = 'suspended' WHERE id = 'usr-orq-bruno'");
    assert.strictEqual(await offered(), 0);
    await pool.query("DELETE FROM app_sessions WHERE node_id = 'orq-pc'");
    await pool.query("UPDATE users SET status = 'active' WHERE id = 'usr-orq-bruno'");
    assert.strictEqual(await offered(), 1);
    await pool.query(
      "UPDATE nodes SET person_user_id = 'usr-orq-anna', person_source = 'assigned' WHERE id = 'orq-pc'"
    );
    await pool.query(
      "INSERT INTO access_groups (id, organization_id, name) VALUES ('orq-in', $1, 'In'), ('orq-out', $1, 'Out')",
      [ORG]
    );
    await pool.query(
      "INSERT INTO access_group_members (id, group_id, user_id) VALUES ('orq-m', 'orq-in', 'usr-orq-anna')"
    );
    await pool.query(
      `INSERT INTO services (id, organization_id, node_id, name, kind, protocol, port)
       VALUES ('orq-svc', $1, 'orq-pc', 'Grouped', 'web', 'TCP', 8099)`,
      [ORG]
    );
    await pool.query(
      `INSERT INTO service_grants (id, service_id, subject, group_id, group_organization_id)
       VALUES ('orq-g1', 'orq-svc', 'group', 'orq-in', $1), ('orq-g2', 'orq-svc', 'group', 'orq-out', $1)`,
      [ORG]
    );
    const { devices, nobodys, groups } = (await of('usr-orq-anna')).body;
    assert.deepStrictEqual(groups, ['orq-in']);
    // In a hidden place the device, and the service on it with its group, are not there.
    await pool.query(
      "INSERT INTO compartments (id, organization_id, name, slug, is_hidden) VALUES ('orq-vault', $1, 'Vault', 'vault', TRUE)",
      [ORG]
    );
    await pool.query("UPDATE nodes SET compartment_id = 'orq-vault' WHERE id = 'orq-pc'");
    await ask({ wanted: 'Proxmox' });
    const hidden = (await of('usr-orq-anna')).body;
    assert.deepStrictEqual([hidden.devices, hidden.nobodys, hidden.groups], [[], [], []]);
    assert.deepStrictEqual(Object.keys((await waiting('auditor'))[0]).sort(), [
      'created_at',
      'id',
      'reason',
      'user_id',
      'username',
      'wanted'
    ]);
    assert.deepStrictEqual([devices.map((d) => [d.id, d.connected]), nobodys], [[['orq-pc', true]], []]);
    assert.strictEqual((await of('usr-orq-stranger')).status, 404);
    for (const who of ['anna', 'auditor']) assert.strictEqual((await of('usr-orq-anna', who)).status, 403);
    await pool.query("DELETE FROM services WHERE id = 'orq-svc'");
    await pool.query("DELETE FROM access_groups WHERE id LIKE 'orq-%'");
    await pool.query("DELETE FROM nodes WHERE id = 'orq-pc'");
    await pool.query("DELETE FROM compartments WHERE id = 'orq-vault'");
  });

  it('tells a late no for a week from the day it was given', async () => {
    const { body } = await ask({ wanted: 'Proxmox' });
    const mine = async () => (await send('get', '/open-requests/mine', undefined, 'anna')).body.request;
    await pool.query("UPDATE open_requests SET created_at = NOW() - INTERVAL '20 days' WHERE id = $1", [
      body.request.id
    ]);
    assert.strictEqual((await mine()).status, 'pending');
    assert.strictEqual((await send('post', `/open-requests/${body.request.id}/deny`, {}, 'admin')).status, 200);
    assert.strictEqual((await mine()).status, 'denied');
    await pool.query("UPDATE open_requests SET decided_at = NOW() - INTERVAL '8 days' WHERE id = $1", [
      body.request.id
    ]);
    assert.strictEqual(await mine(), null);
  });

  it('goes with who leaves, and after its time', async () => {
    await ask({ wanted: 'Proxmox' });
    await ask({ wanted: 'Printer' }, 'bruno');
    await pool.query(
      `UPDATE open_requests SET status = 'denied', decided_at = NOW() - INTERVAL '91 days' WHERE user_id = 'usr-orq-bruno'`
    );
    await PrivacyService.sweep();
    const left = async () => (await pool.query('SELECT user_id FROM open_requests')).rows.map((r) => r.user_id);
    assert.deepStrictEqual(await left(), ['usr-orq-anna']);
    await pool.query(`DELETE FROM memberships WHERE user_id = 'usr-orq-anna'`);
    assert.deepStrictEqual(await left(), []);
    await pool.query(
      `INSERT INTO memberships (id, user_id, organization_id, role) VALUES ('mem-usr-orq-anna', 'usr-orq-anna', $1, 'member')`,
      [ORG]
    );
  });
});
