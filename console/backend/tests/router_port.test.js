const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const request = require('supertest');

process.env.SOVEREIGN_REGISTRATION_TOKEN = crypto.randomBytes(24).toString('hex');

const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { createApp } = require('../server');
const { nodeKey, register } = require('./helpers/nodeEnrolment');
const NetmapService = require('../services/NetmapService');
const { settleAuditWrites } = require('../utils/audit');

/** ADR 0083: a device asks its home router for a port only after an administrator switched that on for it. */
const ORG = 'org-router-port';

describe('The port at the router', () => {
  let helper;
  let pool;
  let app;
  const token = {};
  let able;
  let old;

  const api = (method, path, who, body) =>
    request(app)[method](`/api${path}`).set('Authorization', `Bearer ${token[who]}`).send(body);
  const control = (path, node, extra = {}) =>
    request(app)
      .post(`/v4/control${path}`)
      .set('Authorization', `Bearer ${node.credential}`)
      .send({ node_id: node.id, ...extra });
  const wanted = async (node) => (await control('/netmap', node, { version: 0 })).body.self.router_port;
  const choose = (node, who, on) => api('put', `/nodes/${node.id}/router-port`, who, { on });
  const shown = async (node) => (await api('get', `/nodes/${node.id}`, 'admin')).body.node.router_port;

  before(async () => {
    helper = await setupTestDatabase();
    pool = helper.pool;
    app = createApp();
    await pool.query("INSERT INTO organizations (id, name, slug, default_policy) VALUES ($1::text, $1, $1, 'open')", [
      ORG
    ]);
    for (const role of ['admin', 'member', 'auditor']) {
      const id = `usr-port-${role}`;
      await pool.query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id)
         VALUES ($1::text, $1::text, $1::text || '@example.test', 'x', 'user', $2)`,
        [id, ORG]
      );
      await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
        `mem-${id}`,
        id,
        ORG,
        role
      ]);
      token[role] = await issueConsoleTestToken(
        { id, username: id, role: 'user', organization_id: ORG, org_role: role },
        { expiresIn: '15m' }
      );
    }
    const join = async (capabilities) => {
      const minted = await api('post', '/preauth-keys', 'admin', { pre_approved: true });
      const res = await register(app, {
        public_key_hex: nodeKey(),
        role: 'CLIENT_ORIGIN',
        endpoints: [],
        client_version: '4.0.0',
        capability: { enabled: true, capabilities },
        preauth_key: minted.body.secret
      });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      return { id: res.body.assigned_node_id, credential: res.body.credential };
    };
    able = await join(['router-port-v1']);
    old = await join([]);
  });

  after(async () => {
    if (helper) await helper.cleanup();
  });

  it('is off for every device, and an administrator switches it on and off', async () => {
    assert.strictEqual(await wanted(able), undefined);
    // What a device says before anybody wanted it is not kept.
    assert.strictEqual(
      (await control('/heartbeat', able, { router_port: { state: 'open', port: 51820 } })).status,
      200
    );
    assert.deepStrictEqual(await shown(able), { on: false, state: null });

    const before = (await control('/netmap', able, { version: 0 })).body.version;
    const on = await choose(able, 'admin', true);
    assert.strictEqual(on.status, 200, JSON.stringify(on.body));
    assert.deepStrictEqual(on.body.node.router_port, { on: true, state: null });
    assert.strictEqual(await wanted(able), true);
    assert.ok((await control('/netmap', able, { version: 0 })).body.version > before, 'the device hears of it at once');

    const open = { state: 'open', port: 51820, with: 'UPnP' };
    assert.strictEqual((await control('/heartbeat', able, { router_port: open })).status, 200);
    await pool.query('UPDATE nodes SET is_healthy = TRUE WHERE id = $1', [able.id]);
    assert.deepStrictEqual(await shown(able), { on: true, ...open });
    await control('/heartbeat', able, { router_port: { state: 'refused', with: 'UPnP', code: 725 } });
    assert.deepStrictEqual(await shown(able), { on: true, state: 'refused', with: 'UPnP', code: 725 });
    // The answer of a device that is not heard from is not today's.
    await pool.query('UPDATE nodes SET is_healthy = FALSE WHERE id = $1', [able.id]);
    assert.deepStrictEqual(await shown(able), { on: true, state: null });

    // Nobody comes in to a device in quarantine.
    await pool.query("UPDATE nodes SET is_quarantined = TRUE, quarantine_reason = 'test' WHERE id = $1", [able.id]);
    assert.strictEqual((await NetmapService.buildNetmap(able.id)).self.router_port, undefined);
    await pool.query('UPDATE nodes SET is_quarantined = FALSE, quarantine_reason = NULL WHERE id = $1', [able.id]);

    assert.strictEqual((await choose(able, 'admin', false)).status, 200);
    assert.strictEqual(await wanted(able), undefined);
    assert.deepStrictEqual(await shown(able), { on: false, state: null });
    await settleAuditWrites();
    const { rows } = await pool.query(
      "SELECT event_type FROM audit_events WHERE target_id = $1 AND event_type LIKE 'NODE_ROUTER_PORT%' ORDER BY sequence_num",
      [able.id]
    );
    assert.deepStrictEqual(
      rows.map((r) => r.event_type),
      ['NODE_ROUTER_PORT_ON', 'NODE_ROUTER_PORT_OFF']
    );
  });

  it('is for administrators, and for devices that can ask', async () => {
    assert.strictEqual((await choose(able, 'member', true)).status, 404);
    assert.strictEqual((await choose(able, 'auditor', true)).status, 403);
    for (const bad of [undefined, 'true', 1, null]) assert.strictEqual((await choose(able, 'admin', bad)).status, 400);
    const refused = await choose(old, 'admin', true);
    assert.strictEqual(refused.status, 409);
    assert.strictEqual(refused.body.code, 'device_cannot_ask');
    assert.strictEqual(await shown(old), null);
  });

  it('takes no answer in words of the router', async () => {
    for (const bad of [{ state: 'hello' }, { state: 'open', port: 70000 }, { state: 'refused', with: '<b>' }]) {
      assert.strictEqual((await control('/heartbeat', able, { router_port: bad })).status, 400, JSON.stringify(bad));
    }
  });
});
