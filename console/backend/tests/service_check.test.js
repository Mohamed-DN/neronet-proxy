// Why a service does not open (ADR 0079): what the person is told, what the computer is asked, and what an administrator sees.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const request = require('supertest');

const REGISTRATION_TOKEN = crypto.randomBytes(24).toString('hex');
process.env.SOVEREIGN_REGISTRATION_TOKEN = REGISTRATION_TOKEN;
process.env.SOVEREIGN_VALIDATE_RESPONSES = 'true';

const { setupTestDatabase } = require('./helpers/db');
const { nodeKey, register } = require('./helpers/nodeEnrolment');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { settleAuditWrites } = require('../utils/audit');
const { createApp } = require('../server');
const AlertService = require('../services/AlertService');
const HeartbeatBuffer = require('../services/HeartbeatBuffer');
const ServiceCheck = require('../services/ServiceCheck');

const ORG = 'org-default';

describe('why a service does not open', () => {
  let db;
  let pool;
  let app;
  let nas;
  let phone;
  let service;
  const as = {};

  const enrol = async (capabilities) => {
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
    return { id: res.body.assigned_node_id, auth: { Authorization: `Bearer ${res.body.credential}` } };
  };
  const beat = async (node) => {
    const res = await request(app).post('/v4/control/heartbeat').set(node.auth).send({ node_id: node.id });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body;
  };
  const gone = (node, minutes) =>
    pool.query('UPDATE nodes SET last_heartbeat = NOW() - make_interval(mins => $2) WHERE id = $1', [node.id, minutes]);
  const call = (who, method, path, body) => request(app)[method](`/api/services${path}`).set(as[who]).send(body);
  const check = async (who = 'anna') => {
    const res = await call(who, 'post', `/${service}/checks`);
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body;
  };
  const troubles = async () =>
    (await call('admin', 'get', '')).body.services
      .find((s) => s.id === service)
      .troubles.map(({ id, told_at, ...t }) => t);

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    for (const [name, role] of [
      ['admin', 'admin'],
      ['anna', 'user'],
      ['bruno', 'user']
    ]) {
      const id = `usr-chk-${name}`;
      await pool.query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $2, $1, 'x', $3, $4)`,
        [id, `chk-${name}`, role, ORG]
      );
      await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
        `mem-${id}`,
        id,
        ORG,
        role === 'admin' ? 'admin' : 'member'
      ]);
      const token = await issueConsoleTestToken({ sub: id, id, username: `chk-${name}`, role, organization_id: ORG });
      as[name] = { Authorization: `Bearer ${token}` };
    }
    nas = await enrol(['derp-v2', ServiceCheck.CAPABILITY]);
    phone = await enrol(['derp-v2']);
    await pool.query("UPDATE nodes SET name = 'nas', admission_hold = NULL, is_quarantined = FALSE WHERE id = $1", [
      nas.id
    ]);
    await pool.query(
      "UPDATE nodes SET name = 'phone', person_user_id = 'usr-chk-anna', admission_hold = NULL, is_quarantined = FALSE WHERE id = $1",
      [phone.id]
    );
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM services');
    await pool.query('DELETE FROM alerts_told');
    await beat(nas);
    await beat(phone);
    const made = await call('admin', 'post', '', {
      node_id: nas.id,
      name: 'Photos',
      kind: 'web',
      port: 2342,
      access: [{ subject: 'user', id: 'usr-chk-anna', minutes: null }]
    });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    service = made.body.service.id;
  });

  after(async () => {
    await settleAuditWrites();
    if (db) await db.cleanup();
  });

  it('asks the computer whether the program answers, and believes nobody else', async () => {
    const { id, ...first } = await check();
    assert.deepStrictEqual(first, {
      device: 'connected',
      allowed: true,
      computer: { name: 'nas', on: true },
      program: 'asked'
    });
    assert.ok(!('service_checks' in (await beat(phone))), 'another device was asked');
    assert.deepStrictEqual((await beat(nas)).service_checks, [{ id, port: 2342 }]);

    const say = (node, answers) =>
      request(app)
        .post('/v4/control/service-check')
        .set(node.auth)
        .send({ id, answers })
        .then((res) => res.status);
    assert.strictEqual(await say(phone, true), 409);
    assert.strictEqual(await say(nas, false), 200);
    assert.strictEqual(await say(nas, true), 409, 'the answer cannot be changed afterwards');
    assert.strictEqual((await call('anna', 'get', `/${service}/checks/${id}`)).body.program, 'silent');
    assert.ok(!('service_checks' in (await beat(nas))));
  });

  it('says that the computer is off and since when, and that the person has no connected device', async () => {
    await HeartbeatBuffer.flush();
    await gone(nas, 90);
    await gone(phone, 5);
    const found = await check();
    assert.strictEqual(found.device, 'away');
    assert.strictEqual(found.computer.on, false);
    assert.strictEqual(Math.round((Date.now() - new Date(found.computer.since)) / 60_000), 90);
    assert.strictEqual(found.program, 'unknown');
  });

  it('says that a computer waits for an administrator, and does not ask it', async () => {
    for (const held of ['is_quarantined = TRUE', "admission_hold = 'pending_approval'"]) {
      await pool.query(`UPDATE nodes SET ${held} WHERE id = $1`, [nas.id]);
      try {
        const found = await check();
        assert.deepStrictEqual(found.computer, { name: 'nas', on: false, held: true });
        assert.strictEqual(found.program, 'unknown');
      } finally {
        await pool.query('UPDATE nodes SET is_quarantined = FALSE, admission_hold = NULL WHERE id = $1', [nas.id]);
      }
    }
  });

  it('tells nothing to whoever was not let in', async () => {
    const { id } = await check();
    for (const [who, method, path] of [
      ['bruno', 'post', `/${service}/checks`],
      ['bruno', 'get', `/${service}/checks/${id}`],
      ['bruno', 'post', `/${service}/checks/${id}/tell`],
      ['anna', 'post', '/svc-none/checks']
    ]) {
      assert.strictEqual((await call(who, method, path)).status, 404, `${who} ${method} ${path}`);
    }
    // A rule of an administrator is not told, only that it is not open.
    await pool.query(
      `INSERT INTO acl_rules (id, priority, source_cidr, destination_cidr, protocol, action, description, enabled, organization_id)
       SELECT 'acl-chk', 5, p.overlay_ipv4 || '/32', n.overlay_ipv4 || '/32', 'TCP', 'DROP', 'secret reason', TRUE, $3
         FROM nodes n, nodes p WHERE n.id = $1 AND p.id = $2`,
      [nas.id, phone.id, ORG]
    );
    try {
      const found = await check();
      assert.strictEqual(found.allowed, false);
      assert.ok(!JSON.stringify(found).includes('secret'));
    } finally {
      await pool.query("DELETE FROM acl_rules WHERE id = 'acl-chk'");
    }
  });

  it('reaches an administrator only when the person sends it, once for each service', async () => {
    const { id } = await check();
    assert.deepStrictEqual(await troubles(), []);
    assert.strictEqual((await call('anna', 'post', `/${service}/checks/${id}/tell`)).status, 200);
    const again = await check();
    assert.strictEqual((await call('anna', 'post', `/${service}/checks/${again.id}/tell`)).status, 200);
    assert.deepStrictEqual(await troubles(), [
      {
        user_id: 'usr-chk-anna',
        username: 'chk-anna',
        device: 'connected',
        allowed: true,
        computer: { name: 'nas', on: true },
        program: 'asked'
      }
    ]);
    const { rows } = await pool.query(
      `SELECT kind, organization_id FROM (${AlertService.OPEN}) o WHERE kind = 'trouble'`,
      [true, []]
    );
    assert.deepStrictEqual(rows, [{ kind: 'trouble', organization_id: ORG }]);
    assert.strictEqual((await call('anna', 'delete', `/${service}/troubles/${again.id}`)).status, 403);
    assert.strictEqual((await call('admin', 'delete', `/${service}/troubles/${again.id}`)).status, 200);
    assert.deepStrictEqual(await troubles(), []);
  });

  it('gives up on a computer that does not say, and on somebody who asks all the time', async () => {
    const { id } = await check();
    await pool.query("UPDATE service_checks SET created_at = NOW() - INTERVAL '30 seconds' WHERE id = $1", [id]);
    assert.strictEqual((await call('anna', 'get', `/${service}/checks/${id}`)).body.program, 'unknown');
    assert.ok(!('service_checks' in (await beat(nas))));
    for (let i = 0; i < 9; i++) await check();
    assert.strictEqual((await call('anna', 'post', `/${service}/checks`)).status, 429);
    await pool.query("UPDATE service_checks SET created_at = NOW() - INTERVAL '2 hours'");
    await ServiceCheck.forget();
    assert.strictEqual((await pool.query('SELECT 1 FROM service_checks')).rowCount, 0);
  });

  it('lets ten looks a minute through, also when many come together', async () => {
    await pool.query('DELETE FROM service_checks');
    const all = await Promise.all(Array.from({ length: 30 }, () => call('anna', 'post', `/${service}/checks`)));
    assert.strictEqual(all.filter((res) => res.status === 201).length, 10);
    assert.strictEqual(all.filter((res) => res.status === 429).length, 20);
  });

  it('believes no word that comes after the time to answer', async () => {
    const { id } = await check();
    await pool.query("UPDATE service_checks SET created_at = NOW() - INTERVAL '30 seconds' WHERE id = $1", [id]);
    const res = await request(app).post('/v4/control/service-check').set(nas.auth).send({ id, answers: true });
    assert.strictEqual(res.status, 409);
  });

  it('keeps what was sent before when the new one was forgotten while it was sent', async () => {
    const first = await check();
    await ServiceCheck.tell(ORG, service, first.id, 'usr-chk-anna');
    const second = await check();
    const { connect } = pool;
    pool.connect = async (...args) => {
      pool.connect = connect;
      await connect.call(pool).then(async (client) => {
        await client.query('DELETE FROM service_checks WHERE id = $1', [second.id]);
        client.release();
      });
      return connect.apply(pool, args);
    };
    // The first look at the pool is a query of its own, so the row is there then.
    const { query } = pool;
    pool.query = async (...args) => {
      const client = await connect.call(pool);
      try {
        return await client.query(...args);
      } finally {
        client.release();
      }
    };
    try {
      await assert.rejects(ServiceCheck.tell(ORG, service, second.id, 'usr-chk-anna'), { status: 404 });
    } finally {
      pool.connect = connect;
      pool.query = query;
    }
    const left = await pool.query('SELECT id FROM service_checks WHERE told_at IS NOT NULL');
    assert.deepStrictEqual(left.rows, [{ id: first.id }]);
  });
});
