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
});
