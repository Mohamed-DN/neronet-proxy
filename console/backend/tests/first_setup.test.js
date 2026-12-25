// The installer's step inside a new server (ADR 0054): the first account and the gateway for phones.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { nodeKey, register } = require('./helpers/nodeEnrolment');
const { settleAuditWrites } = require('../utils/audit');
const { createApp } = require('../server');
const { bootstrapPostgresAdmin } = require('../db/seed');
const { run } = require('../scripts/first-setup');
const SignedDeviceList = require('../services/SignedDeviceList');
const { exitCandidates } = require('../services/ExitService');

const PASSWORD = 'a long enough "pass$word"';
const login = (app, username, password) => request(app).post('/api/auth/login').send({ username, password });

describe('first setup', () => {
  let db;
  let pool;
  let app;
  const setup = (input) => run(JSON.stringify(input));

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    await pool.query("DELETE FROM users WHERE role = 'super-admin'");
    await bootstrapPostgresAdmin(pool);
  });
  after(async () => {
    await settleAuditWrites();
    await db.cleanup();
  });

  it('refuses a name or a password that the console would not take', async () => {
    await assert.rejects(setup({ username: 'a b', password: PASSWORD }), /username/);
    await assert.rejects(setup({ username: 'mira', password: 'short' }), /password/);
  });

  it('gives the first account its name and password, and again until somebody signs in', async () => {
    assert.deepStrictEqual(await setup({ username: 'someone', password: PASSWORD }), { account: 'set' });
    assert.deepStrictEqual(await setup({ username: 'mira', password: PASSWORD }), { account: 'set' });
    assert.strictEqual((await login(app, 'someone', PASSWORD)).status, 401);
    assert.ok([200, 202].includes((await login(app, 'mira', PASSWORD)).status));
    await issueConsoleTestToken({ id: 'usr-admin', username: 'mira', role: 'super-admin' });
    assert.deepStrictEqual(await setup({ username: 'thief', password: PASSWORD }), { account: 'in_use' });
    const { rows } = await pool.query("SELECT username FROM users WHERE id = 'usr-admin'");
    assert.strictEqual(rows[0].username, 'mira');
  });

  it('names the gateway once it has enrolled, and never writes the password down', async () => {
    const gateway = { node_id: 'node-none', endpoint: 'home.example.org:51820' };
    assert.deepStrictEqual(await setup({ gateway }), { gateway: 'waiting' });
    const node = await register(app, {
      public_key_hex: nodeKey(),
      role: 'CLIENT_ORIGIN',
      endpoints: [],
      capability: { enabled: false }
    });
    gateway.node_id = node.body.assigned_node_id;
    await pool.query("UPDATE nodes SET organization_id = 'org-default' WHERE id = $1", [gateway.node_id]);
    assert.deepStrictEqual(await setup({ gateway }), { gateway: 'set' });
    assert.deepStrictEqual(await setup({ gateway }), { gateway: 'set' });
    const { rows } = await pool.query(
      'SELECT profile_gateway_endpoint AS at, is_default_profile_gateway AS first, admission_hold AS hold FROM nodes WHERE id = $1',
      [gateway.node_id]
    );
    assert.deepStrictEqual(rows, [{ at: 'home.example.org:51820', first: true, hold: null }]);
    await assert.rejects(setup({ gateway: { ...gateway, endpoint: 'no port' } }), /endpoint/);
    await settleAuditWrites();
    const trail = await pool.query("SELECT 1 FROM audit_events WHERE audit_events::text LIKE '%long enough%'");
    assert.strictEqual(trail.rowCount, 0);
  });

  it('lets devices leave through the gateway for phones, and no longer', async () => {
    const node = async () => (await pool.query('SELECT id, role FROM nodes WHERE is_default_profile_gateway')).rows[0];
    const role = async () => (await node()).role;
    const { id } = await node();
    assert.deepStrictEqual(await setup({ exit: { node_id: 'node-none', on: true } }), { exit: 'waiting' });
    assert.deepStrictEqual(await setup({ exit: { node_id: id, on: true } }), { exit: 'set' });
    assert.strictEqual(await role(), 'EXIT_BRIDGE');
    assert.strictEqual((await exitCandidates('org-default')).length, 1);
    assert.deepStrictEqual(await setup({ exit: { node_id: id, on: false } }), { exit: 'set' });
    assert.strictEqual(await role(), 'CLIENT_ORIGIN');
    assert.strictEqual((await exitCandidates('org-default')).length, 0);
    await assert.rejects(setup({ exit: { node_id: id } }), /exit/);
  });

  it('allows the ways for strict networks, and says when somebody came in through them', async () => {
    const AccessMethods = require('../services/AccessMethodService');
    const allowed = async () => (await AccessMethods.getSettings('org-default')).amneziawg;
    assert.deepStrictEqual(await setup({ strict: true }), { strict: 'on' });
    assert.strictEqual(await allowed(), true);
    assert.deepStrictEqual(await setup({ ways: true }), { ways: {} });
    const at = new Date('2026-12-20T10:00:00Z');
    await pool.query(
      `INSERT INTO nodes (id, user_id, name, public_key, overlay_ipv4, overlay_ipv6, device_kind, access_method, organization_id, last_handshake_at)
       VALUES ('prof-hidden', 'usr-admin', 'laptop', $1, '100.64.9.9', 'fd7a:115c:a1e0::99', 'profile', 'amneziawg', 'org-default', $2)`,
      [nodeKey(), at]
    );
    assert.deepStrictEqual(await setup({ ways: true }), { ways: { amneziawg: { devices: 1, last: at } } });
    assert.deepStrictEqual(await setup({ strict: false }), { strict: 'off' });
    assert.strictEqual(await allowed(), false);
    await assert.rejects(setup({ strict: 1 }), /strict/);
  });

  it("hands out the owner's signed list and names who is not on it", async () => {
    assert.deepStrictEqual(await setup({ signed: true }), { signed: { bundle: '', waiting: [] } });
    const list = { organization: 'org-default', serial: 1, devices: [{ node_id: 'gone', name: 'old phone' }] };
    const bundle = JSON.stringify({
      context: 'neronet/membership/v1',
      payload: Buffer.from(JSON.stringify(list)).toString('base64'),
      signatures: [{}]
    });
    await SignedDeviceList.put('org-default', bundle, { id: 'usr-admin', username: 'mira' }, null);
    const { signed } = await setup({ signed: true });
    assert.strictEqual(signed.bundle, bundle);
    assert.ok(signed.waiting.includes('laptop') && signed.waiting.includes('old phone'), signed.waiting.join());
  });
});
