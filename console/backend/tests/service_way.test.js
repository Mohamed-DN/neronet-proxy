// Where the way of one person to one service ends, asked by an administrator (ADR 0093).
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const request = require('supertest');

const REGISTRATION_TOKEN = crypto.randomBytes(24).toString('hex');
process.env.SOVEREIGN_REGISTRATION_TOKEN = REGISTRATION_TOKEN;
process.env.SOVEREIGN_VALIDATE_RESPONSES = 'true';

const { setupTestDatabase } = require('./helpers/db');
const { nodeKey, register } = require('./helpers/nodeEnrolment');
const { issueConsoleTestToken, openHidden } = require('./helpers/consoleSession');
const { settleAuditWrites } = require('../utils/audit');
const { createApp } = require('../server');
const AlertService = require('../services/AlertService');
const HeartbeatBuffer = require('../services/HeartbeatBuffer');
const ServiceAccess = require('../services/ServiceAccess');
const ServiceCheck = require('../services/ServiceCheck');

const ORG = 'org-way';
const OTHER = 'org-way-other';
const SECRET = 'cmp-way-hidden';

describe('where the way of a person ends', () => {
  let db;
  let pool;
  let app;
  let nas;
  const as = {};

  const call = (who, method, path, body) => request(app)[method](`/api/services${path}`).set(as[who]).send(body);
  const ask = (who, person, service = 'svc-way') => call(who, 'post', `/${service}/checks`, { person });
  const way = async (who = 'admin', person = 'usr-way-anna', service = 'svc-way') => {
    const res = await ask(who, person, service);
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body;
  };
  const beat = async () => {
    const res = await request(app).post('/v4/control/heartbeat').set(nas.auth).send({ node_id: nas.id });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body;
  };
  const says = (id, answers) =>
    request(app).post('/v4/control/service-check').set(nas.auth).send({ id, answers }).expect(200);

  async function device(id, n, { person = 'usr-way-anna', compartment = null, heard = 5, more = {} } = {}) {
    await pool.query(
      `INSERT INTO nodes (id, organization_id, name, overlay_ipv4, overlay_ipv6, public_key, role, user_id, person_user_id,
                          person_source, compartment_id, last_heartbeat)
       VALUES ($1, $2, $1, $3, $4, $5, 'CLIENT_ORIGIN', 'usr-way-owner', $6, 'assigned', $7, NOW() - make_interval(secs => $8))`,
      [id, ORG, `100.64.90.${n}`, `fd00:90::${n}`, `WayKey-${id}`, person, compartment, heard]
    );
    for (const [column, value] of Object.entries(more)) {
      await pool.query(`UPDATE nodes SET ${column} = $2 WHERE id = $1`, [id, value]);
    }
  }
  const service = (id, node, port, { host = null, wakes = false } = {}) =>
    pool.query(
      `INSERT INTO services (id, organization_id, node_id, name, kind, protocol, port, dns_label, lan_host, lan_port, wake,
                             lan_wakes)
       VALUES ($1, $2, $3, $1, 'web', 'TCP', $4, $1, $5, $6, $7, $7)`,
      [id, ORG, node, port, host, host && 445, wakes]
    );
  const letIn = (subject, id, to = 'svc-way') =>
    ServiceAccess.grant(ORG, to, { subject, id, minutes: null }, { actorId: 'usr-way-owner', sight: 'root' });
  const group = async (id, member) => {
    await pool.query('INSERT INTO access_groups (id, organization_id, name) VALUES ($1, $2, $1)', [id, ORG]);
    await pool.query('INSERT INTO access_group_members (id, group_id, user_id, node_id) VALUES ($1, $1, $2, $3)', [
      id,
      member.user ?? null,
      member.node ?? null
    ]);
  };

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    for (const org of [ORG, OTHER]) {
      await pool.query(`INSERT INTO organizations (id, name, slug, default_policy) VALUES ($1, $1, $1, 'open')`, [org]);
    }
    for (const [name, org, role] of [
      ['owner', ORG, 'owner'],
      ['admin', ORG, 'admin'],
      ['network', ORG, 'network_admin'],
      ['auditor', ORG, 'auditor'],
      ['anna', ORG, 'member'],
      ['bruno', ORG, 'member'],
      ['stranger', OTHER, 'admin']
    ]) {
      const id = `usr-way-${name}`;
      await pool.query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $2, $1, 'x', 'user', $3)`,
        [id, `way-${name}`, org]
      );
      await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
        `mem-${id}`,
        id,
        org,
        role
      ]);
      const claims = { sub: id, id, username: `way-${name}`, role: 'user', organization_id: org };
      as[name] = { Authorization: `Bearer ${await issueConsoleTestToken(claims)}` };
      if (name === 'admin') {
        as.root = { Authorization: `Bearer ${await issueConsoleTestToken({ ...claims, compartment_access: 'root' })}` };
      }
    }
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, is_hidden) VALUES ($1, $2, 'Vault', 'vault', TRUE)`,
      [SECRET, ORG]
    );
    await openHidden('usr-way-admin');
    const enrolled = await register(
      app,
      {
        public_key_hex: nodeKey(),
        role: 'CLIENT_ORIGIN',
        capability: {
          country_code: 'IT',
          transports: ['udp'],
          capabilities: ['derp-v2', ServiceCheck.CAPABILITY, 'lan-share-v1', 'lan-wake-v1', 'lan-wake-now-v1']
        }
      },
      { token: REGISTRATION_TOKEN }
    );
    assert.strictEqual(enrolled.status, 200, JSON.stringify(enrolled.body));
    nas = {
      id: enrolled.body.assigned_node_id,
      auth: { Authorization: `Bearer ${enrolled.body.credential}` }
    };
    await pool.query(`UPDATE nodes SET name = 'nas', organization_id = $2, person_user_id = NULL WHERE id = $1`, [
      nas.id,
      ORG
    ]);
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM services');
    await pool.query('DELETE FROM access_groups');
    await pool.query('DELETE FROM acl_rules WHERE organization_id = $1', [ORG]);
    await pool.query('DELETE FROM nodes WHERE organization_id = $1 AND id <> $2', [ORG, nas.id]);
    await pool.query(
      `UPDATE nodes SET is_quarantined = FALSE, admission_hold = NULL, compartment_id = NULL,
              lan_networks = '{192.168.7.0/24}' WHERE id = $1`,
      [nas.id]
    );
    await service('svc-way', nas.id, 2342);
    await beat();
  });

  after(async () => {
    await settleAuditWrites();
    if (db) await db.cleanup();
  });

  it('names each stop when all is well, and asks the program as before', async () => {
    await device('phone', 1);
    await letIn('user', 'usr-way-anna');
    const { id, ...found } = await way();
    const { heard } = found.devices[0];
    assert.ok(Date.now() - new Date(heard) < 60_000);
    assert.deepStrictEqual(found, {
      device: 'connected',
      allowed: true,
      person: { id: 'usr-way-anna', name: 'way-anna' },
      devices: [{ id: 'phone', name: 'phone', connected: true, heard }],
      via: 'phone',
      access: [{ subject: 'user' }],
      computer: { id: nas.id, name: 'nas', on: true },
      program: 'asked'
    });
    assert.deepStrictEqual((await beat()).service_checks, [{ id, port: 2342 }]);
    await says(id, true);
    const later = await call('admin', 'get', `/svc-way/checks/${id}`);
    assert.strictEqual(later.body.program, 'answers');
    assert.strictEqual(later.headers['cache-control'], 'no-store');
  });

  it('leaves the answer for the person themselves as it was', async () => {
    await device('phone', 1);
    await letIn('user', 'usr-way-anna');
    const res = await call('anna', 'post', '/svc-way/checks');
    const { id, ...found } = res.body;
    assert.deepStrictEqual(found, {
      device: 'connected',
      allowed: true,
      computer: { name: 'nas', on: true },
      program: 'asked'
    });
    // An administrator who asks about nobody asks about themselves, and has no access here.
    assert.strictEqual((await call('admin', 'post', '/svc-way/checks')).status, 404);
  });

  it('is for administrators of the organisation, about people of it', async () => {
    await letIn('user', 'usr-way-anna');
    for (const who of ['anna', 'bruno', 'network', 'auditor']) {
      const res = await ask(who, 'usr-way-anna');
      assert.strictEqual(res.status, 403, who);
      assert.strictEqual(res.body.code, 'administrators_only');
    }
    const elsewhere = await ask('stranger', 'usr-way-stranger');
    assert.deepStrictEqual([elsewhere.status, elsewhere.body.code], [404, 'no_such_service']);
    const answers = [];
    for (const person of ['usr-way-stranger', 'usr-none']) answers.push(await ask('admin', person));
    assert.deepStrictEqual(
      answers.map((r) => [r.status, r.body]),
      Array(2).fill([404, { error: 'no such person in the organisation', code: 'no_such_person' }])
    );
    for (const person of ['', 7, null, ['usr-way-anna'], 'a\u0000b', 'x'.repeat(65)]) {
      assert.strictEqual((await ask('admin', person)).status, 400, JSON.stringify(person));
    }
    assert.strictEqual((await pool.query('SELECT 1 FROM service_checks')).rowCount, 0);
  });

  it('says where the device stands: unknown, away, isolated or waiting', async () => {
    await letIn('user', 'usr-way-anna');
    const none = await way();
    assert.deepStrictEqual([none.device, none.devices, none.via, none.allowed], ['unknown', [], null, true]);

    await device('phone', 1, { heard: 7200 });
    const away = await way();
    assert.deepStrictEqual([away.device, away.devices[0].connected, away.via], ['away', false, 'phone']);
    assert.strictEqual(Math.round((Date.now() - new Date(away.devices[0].heard)) / 3_600_000), 2);

    await pool.query(`UPDATE nodes SET device_kind = 'profile', last_handshake_at = NULL WHERE id = 'phone'`);
    assert.deepStrictEqual((await way()).devices, [{ id: 'phone', name: 'phone', connected: false }]);
    await pool.query(`UPDATE nodes SET last_handshake_at = NOW() WHERE id = 'phone'`);
    assert.strictEqual((await way()).device, 'connected');

    await pool.query(`UPDATE nodes SET is_quarantined = TRUE WHERE id = 'phone'`);
    const isolated = await way();
    assert.deepStrictEqual(
      [isolated.devices[0].held, isolated.reason, isolated.allowed],
      ['isolated', undefined, true]
    );
    await pool.query(`UPDATE nodes SET admission_hold = 'pending_approval' WHERE id = 'phone'`);
    assert.strictEqual((await way()).devices[0].held, 'waiting');
  });

  it('follows the device that gets furthest', async () => {
    await device('a-tablet', 1, { heard: 7200 });
    await device('b-old', 2, { more: { is_quarantined: true } });
    await device('c-phone', 3);
    assert.strictEqual((await way()).via, 'c-phone');
    await letIn('user', 'usr-way-anna');
    assert.strictEqual((await way()).via, 'c-phone');
    // Only one of them has the access.
    await pool.query("DELETE FROM service_grants WHERE service_id = 'svc-way'");
    await letIn('device', 'a-tablet');
    const { via, access, device: state } = await way();
    assert.deepStrictEqual([via, state], ['a-tablet', 'away']);
    assert.deepStrictEqual(access, [{ subject: 'device', id: 'a-tablet', name: 'a-tablet' }]);
  });

  it('says from where the access comes', async () => {
    await device('phone', 1);
    const none = await way();
    assert.deepStrictEqual([none.access, none.allowed, none.reason], [[], false, undefined]);
    await group('Family', { user: 'usr-way-anna' });
    await letIn('group', 'Family');
    await letIn('user', 'usr-way-anna');
    await letIn('everyone');
    const all = await way();
    assert.strictEqual(all.allowed, true);
    assert.deepStrictEqual(
      all.access.sort((a, b) => a.subject.localeCompare(b.subject)),
      [{ subject: 'everyone' }, { subject: 'group', id: 'Family', name: 'Family' }, { subject: 'user' }]
    );
  });

  it('says why an access is closed all the same: a rule, or another sub-network', async () => {
    await device('phone', 1);
    await letIn('user', 'usr-way-anna');
    await pool.query(
      `INSERT INTO acl_rules (id, priority, source_cidr, destination_cidr, protocol, action, description, enabled, organization_id)
       SELECT 'acl-way', 5, p.overlay_ipv4 || '/32', n.overlay_ipv4 || '/32', 'TCP', 'DROP', 'no photos', TRUE, $2
         FROM nodes n, nodes p WHERE n.id = $1 AND p.id = 'phone'`,
      [nas.id, ORG]
    );
    const ruled = await way();
    assert.deepStrictEqual(
      [ruled.allowed, ruled.reason, ruled.rule],
      [false, 'rule', { id: 'acl-way', description: 'no photos' }]
    );
    await pool.query("DELETE FROM acl_rules WHERE id = 'acl-way'");
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug) VALUES ('cmp-way-guests', $1, 'Guests', 'guests')
       ON CONFLICT DO NOTHING`,
      [ORG]
    );
    await pool.query("UPDATE nodes SET compartment_id = 'cmp-way-guests' WHERE id = 'phone'");
    const apart = await way();
    assert.deepStrictEqual([apart.allowed, apart.reason], [false, 'subnet']);
  });

  it('names the hours of an access that is closed now, and only as long as no other one lets in', async () => {
    await device('phone', 1);
    const hours = { days: [((new Date().getUTCDay() + 3) % 7) + 1], from: '08:00', to: '18:00', time_zone: 'UTC' };
    const actor = { actorId: 'usr-way-owner', sight: 'root' };
    await ServiceAccess.grant(ORG, 'svc-way', { subject: 'user', id: 'usr-way-anna', minutes: null, hours }, actor);
    const closed = await way();
    assert.deepStrictEqual([closed.allowed, closed.reason, closed.hours], [false, 'hours', hours]);
    assert.deepStrictEqual(closed.access, [{ subject: 'user' }]);

    await letIn('everyone');
    const open = await way();
    assert.deepStrictEqual([open.allowed, open.reason, open.hours], [true, undefined, undefined]);
  });

  it('says that the computer is off or held', async () => {
    await device('phone', 1);
    await letIn('user', 'usr-way-anna');
    await pool.query('UPDATE nodes SET is_quarantined = TRUE WHERE id = $1', [nas.id]);
    const held = await way();
    assert.deepStrictEqual(held.computer, { id: nas.id, name: 'nas', on: false, held: true });
    assert.deepStrictEqual([held.allowed, held.reason, held.program], [true, undefined, 'unknown']);
    await pool.query('UPDATE nodes SET is_quarantined = FALSE WHERE id = $1', [nas.id]);
    await HeartbeatBuffer.flush();
    await pool.query("UPDATE nodes SET last_heartbeat = NOW() - INTERVAL '90 minutes' WHERE id = $1", [nas.id]);
    const off = await way();
    assert.strictEqual(off.computer.on, false);
    assert.strictEqual(Math.round((Date.now() - new Date(off.computer.since)) / 60_000), 90);
  });

  it('gives nothing hidden away: no service, no device, no group, no count', async () => {
    await device('vault-phone', 1, { compartment: SECRET });
    await group('Vaults', { node: 'vault-phone' });
    await letIn('group', 'Vaults');
    await letIn('device', 'vault-phone');
    const seen = await way();
    assert.deepStrictEqual(
      [seen.device, seen.devices, seen.via, seen.access, seen.allowed, seen.reason],
      ['unknown', [], null, [], false, undefined]
    );
    assert.ok(!/vault/i.test(JSON.stringify(seen)));

    const whole = await way('root');
    assert.deepStrictEqual(
      whole.devices.map((d) => d.id),
      ['vault-phone']
    );
    assert.deepStrictEqual(whole.access.map((a) => a.subject).sort(), ['device', 'group']);
    assert.ok(!('as_root' in whole));
    // What was told while hidden sub-networks were open is not read again after they were closed.
    assert.strictEqual((await call('root', 'get', `/svc-way/checks/${whole.id}`)).status, 200);
    assert.strictEqual((await call('admin', 'get', `/svc-way/checks/${whole.id}`)).status, 404);

    await pool.query('UPDATE nodes SET compartment_id = $2 WHERE id = $1', [nas.id, SECRET]);
    const [hidden, missing] = [await ask('admin', 'usr-way-anna'), await ask('admin', 'usr-way-anna', 'svc-none')];
    assert.deepStrictEqual([hidden.status, hidden.body], [404, missing.body]);
    assert.strictEqual((await call('admin', 'get', `/svc-way/checks/${seen.id}`)).status, 404);
    assert.strictEqual((await ask('root', 'usr-way-anna')).status, 201);
  });

  it('belongs to who asked, is never sent, and ends with their role', async () => {
    await device('phone', 1);
    await letIn('user', 'usr-way-anna');
    const { id } = await way();
    for (const [who, method, path] of [
      ['anna', 'get', ''],
      ['owner', 'get', ''],
      ['anna', 'post', '/tell']
    ]) {
      assert.strictEqual((await call(who, method, `/svc-way/checks/${id}${path}`)).status, 404, `${who} ${path}`);
    }
    const sent = await call('admin', 'post', `/svc-way/checks/${id}/tell`);
    assert.deepStrictEqual([sent.status, sent.body.code], [409, 'about_somebody_else']);
    assert.deepStrictEqual(await ServiceCheck.toldAbout(['svc-way']), []);
    const { rows } = await pool.query(`SELECT 1 FROM (${AlertService.OPEN}) o WHERE kind = 'trouble'`, [true, []]);
    assert.deepStrictEqual(rows, []);
    await assert.rejects(ServiceCheck.read(ORG, 'svc-way', id, 'usr-way-admin'), { status: 404 });
  });

  it('counts ten looks a minute for who asks, and none for the person', async () => {
    await letIn('user', 'usr-way-anna');
    const all = await Promise.all(Array.from({ length: 15 }, () => ask('admin', 'usr-way-anna')));
    assert.strictEqual(all.filter((r) => r.status === 201).length, 10);
    assert.strictEqual(all.filter((r) => r.status === 429).length, 5);
    assert.strictEqual((await call('anna', 'post', '/svc-way/checks')).status, 201);
  });

  it('wakes the thing beside the computer once, when it did not answer and can be woken', async () => {
    await device('phone', 1);
    await service('svc-attic', nas.id, 2343, { host: '192.168.7.20', wakes: true });
    await letIn('user', 'usr-way-anna', 'svc-attic');
    const { id, computer } = await way('admin', 'usr-way-anna', 'svc-attic');
    assert.deepStrictEqual(computer, { id: nas.id, name: 'nas', on: true, beside: true, wakes: true });
    const wake = (who = 'admin') => call(who, 'post', `/svc-attic/checks/${id}/wake`);
    assert.strictEqual((await wake()).status, 409, 'before it was silent');
    await says(id, false);
    assert.strictEqual((await wake('network')).status, 403);
    assert.strictEqual((await wake('owner')).status, 404);
    assert.strictEqual((await wake()).status, 200);
    assert.strictEqual((await wake()).status, 409, 'twice');
    assert.deepStrictEqual((await beat()).wake_ports, [2343]);
    assert.strictEqual((await beat()).wake_ports, undefined, 'told twice');
    assert.strictEqual((await wake()).status, 409, 'again after it was told');
    assert.ok(!('wake_asked_at' in (await call('admin', 'get', `/svc-attic/checks/${id}`)).body));
    await settleAuditWrites();
    const { rows } = await pool.query(
      `SELECT actor_user_id, target_id FROM audit_events WHERE event_type = 'SERVICE_WOKEN'`
    );
    assert.deepStrictEqual(rows, [{ actor_user_id: 'usr-way-admin', target_id: 'svc-attic' }]);

    await pool.query("UPDATE services SET lan_wakes = FALSE WHERE id = 'svc-attic'");
    assert.deepStrictEqual((await way('admin', 'usr-way-anna', 'svc-attic')).computer.wakes, undefined);
  });

  it('says that rules close a part of a whole home network', async () => {
    await device('phone', 1);
    await pool.query(
      `UPDATE nodes SET lan_whole = TRUE, node_capabilities = node_capabilities || '{lan-network-v1}' WHERE id = ANY($1)`,
      [[nas.id, 'phone']]
    );
    await pool.query(
      `INSERT INTO services (id, organization_id, node_id, name, kind, protocol, lan_network, mapped_network)
       VALUES ('svc-home', $1, $2, 'Home', 'network', 'ALL', '192.168.7.0/24', '100.112.7.0/24')`,
      [ORG, nas.id]
    );
    await pool.query("INSERT INTO service_carriers (service_id, node_id) VALUES ('svc-home', $1)", [nas.id]);
    await letIn('user', 'usr-way-anna', 'svc-home');
    const open = await way('admin', 'usr-way-anna', 'svc-home');
    assert.deepStrictEqual([open.allowed, open.partly, open.program], [true, undefined, 'unknown']);
    await pool.query(
      `INSERT INTO acl_rules (id, priority, source_cidr, destination_cidr, protocol, action, enabled, organization_id)
       VALUES ('acl-way-home', 5, '0.0.0.0/0', '192.168.7.9/32', 'ALL', 'DROP', TRUE, $1)`,
      [ORG]
    );
    const parts = await way('admin', 'usr-way-anna', 'svc-home');
    assert.deepStrictEqual([parts.allowed, parts.partly], [true, true]);
  });
});
