// Things of the home network (ADR 0058): what a device may open, where its port leads, and what it says of them.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { nodeKey, register } = require('./helpers/nodeEnrolment');
const { settleAuditWrites } = require('../utils/audit');
const { createApp } = require('../server');
const HomeNetwork = require('../services/HomeNetwork');
const NetmapService = require('../services/NetmapService');

const ORG = 'org-default';

describe('things of the home network', () => {
  let db;
  let pool;
  let app;
  let admin;
  let gateway;

  async function enrol(capability) {
    const res = await register(app, {
      public_key_hex: nodeKey(),
      role: 'CLIENT_ORIGIN',
      endpoints: [],
      capability: { enabled: false, ...capability }
    });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return { id: res.body.assigned_node_id, credential: res.body.credential };
  }

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id)
       VALUES ('usr-lan', 'usr-lan', 'usr-lan', 'x', 'admin', $1)`,
      [ORG]
    );
    await pool.query(
      "INSERT INTO memberships (id, user_id, organization_id, role) VALUES ('mem-lan', 'usr-lan', $1, 'admin')",
      [ORG]
    );
    const token = await issueConsoleTestToken({
      sub: 'usr-lan',
      id: 'usr-lan',
      username: 'usr-lan',
      role: 'admin',
      organization_id: ORG
    });
    admin = { Authorization: `Bearer ${token}` };
    gateway = await enrol({
      capabilities: [HomeNetwork.CAPABILITY, 'decoy-v1'],
      lan_networks: ['192.168.7.0/24', '8.8.8.0/24', '0.0.0.0/0']
    });
  });

  beforeEach(() => pool.query('DELETE FROM services'));

  after(async () => {
    await settleAuditWrites();
    if (db) await db.cleanup();
  });

  const add = (extra = {}) =>
    request(app)
      .post('/api/services')
      .set(admin)
      .send({
        node_id: gateway.id,
        name: 'Printer',
        kind: 'printer',
        lan_host: '192.168.7.60',
        lan_port: 631,
        ...extra
      });
  const change = (id, body) => request(app).put(`/api/services/${id}`).set(admin).send(body);
  const shares = async (id = gateway.id) => (await NetmapService.buildNetmap(id)).self.lan_shares;
  const listed = async () => (await request(app).get('/api/services').set(admin)).body.services;

  it('keeps only private networks of a device, and only from one that can open them', async () => {
    const { rows } = await pool.query('SELECT lan_networks FROM nodes WHERE id = $1', [gateway.id]);
    assert.deepStrictEqual(rows[0].lan_networks, ['192.168.7.0/24']);
    const old = await enrol({ lan_networks: ['192.168.7.0/24'] });
    const res = await add({ node_id: old.id });
    assert.deepStrictEqual([res.status, res.body.code], [409, 'no_home_network']);
    const seen = await request(app).get(`/api/nodes/${gateway.id}`).set(admin);
    assert.deepStrictEqual((seen.body.node || seen.body).lan_networks, ['192.168.7.0/24']);
  });

  it('does not take a computer behind the device for the screen of the device', async () => {
    const desktop = { name: 'PC', kind: 'desktop', lan_port: 7610, access: [{ subject: 'everyone', minutes: null }] };
    const res = await add(desktop);
    assert.deepStrictEqual([res.status, res.body.service.port], [201, 7610]);
    assert.strictEqual((await NetmapService.buildNetmap(gateway.id)).self.shared_screen, undefined);
    const mine = (await request(app).get('/api/services/mine').set(admin)).body.services;
    assert.deepStrictEqual(
      mine.map((s) => [s.name, s.at_home]),
      [['PC', true]]
    );
  });

  it('gives a thing a port of the device, and tells the device where it leads', async () => {
    const first = await add();
    assert.strictEqual(first.status, 201, JSON.stringify(first.body));
    assert.strictEqual(first.body.service.port, 631);
    const second = await add({ name: 'Upstairs', lan_host: '192.168.7.51' });
    assert.strictEqual(second.body.service.port, 20000, 'the usual port is taken by the other printer');
    assert.deepStrictEqual(await shares(), [
      { port: 631, host: '192.168.7.60', host_port: 631 },
      { port: 20000, host: '192.168.7.51', host_port: 631 }
    ]);
    // Nobody is on its list, so nobody gets in, as with every service.
    const rules = await require('../services/AclEngine').listRules(ORG);
    assert.ok(rules.some((r) => r.port_start === 20000 && r.action === 'DROP'));

    await request(app).delete(`/api/services/${first.body.service.id}`).set(admin);
    assert.deepStrictEqual(await shares(), [{ port: 20000, host: '192.168.7.51', host_port: 631 }]);
  });

  it('has a sleeping computer woken when an administrator wants that and the device can', async () => {
    const { id } = (await add({ wake: true })).body.service;
    const state = async () => (await listed()).find((s) => s.id === id).wake;
    assert.strictEqual(await state(), 'unable', 'the device is too old for it');
    assert.strictEqual((await shares())[0].wake, undefined);

    await pool.query(
      "UPDATE nodes SET node_capabilities = array_append(node_capabilities, 'lan-wake-v1') WHERE id = $1",
      [gateway.id]
    );
    try {
      assert.strictEqual(await state(), 'unknown');
      assert.deepStrictEqual(await shares(), [{ port: 631, host: '192.168.7.60', host_port: 631, wake: true }]);
      const beat = (wakes) =>
        request(app)
          .post('/v4/control/heartbeat')
          .set('Authorization', `Bearer ${gateway.credential}`)
          .send({ node_id: gateway.id, lan_shares: [{ port: 631, state: 'no_answer', ...wakes }] });
      assert.strictEqual((await beat({ wakes: true })).status, 200);
      assert.strictEqual(await state(), 'ready');
      await change(id, { name: 'Computer' });
      assert.strictEqual(await state(), 'ready');
      await change(id, { lan_host: '192.168.7.77' });
      assert.strictEqual(await state(), 'unknown', 'another computer has another card');
      await change(id, { wake: false });
      assert.strictEqual(await state(), 'off');
      assert.strictEqual((await shares())[0].wake, undefined);
      await change(id, { wake: true });
      await beat({ wakes: true });
      await change(id, { wake: false });
      await change(id, { wake: true });
      assert.strictEqual(await state(), 'unknown', 'the device has not heard of the change yet');

      const program = { name: 'Web', kind: 'web', port: 80, lan_host: undefined, lan_port: undefined };
      assert.strictEqual((await add({ ...program, wake: true })).body.code, 'invalid_request');
      const web = (await add(program)).body.service;
      assert.strictEqual((await change(web.id, { wake: true })).status, 400);
    } finally {
      await pool.query(
        "UPDATE nodes SET node_capabilities = array_remove(node_capabilities, 'lan-wake-v1') WHERE id = $1",
        [gateway.id]
      );
    }
  });

  it('refuses what the device does not offer', async () => {
    for (const [extra, status, code] of [
      [{ lan_host: '192.168.2.50' }, 400, 'outside_home_network'],
      [{ lan_host: '127.0.0.1' }, 400, 'outside_home_network'],
      [{ lan_host: '192.168.7.0' }, 400, 'outside_home_network'],
      [{ lan_host: '192.168.7.255' }, 400, 'outside_home_network'],
      [{ lan_host: 'printer.local' }, 400, 'invalid_address'],
      [{ lan_host: null }, 400, 'invalid_address'],
      [{ lan_port: undefined }, 400, 'invalid_port'],
      [{ protocol: 'UDP' }, 400, 'invalid_request']
    ]) {
      const res = await add(extra);
      assert.deepStrictEqual([res.status, res.body.code], [status, code], JSON.stringify(extra));
    }
    assert.deepStrictEqual(await listed(), []);
    // And says what it does offer, which is set on that computer.
    assert.deepStrictEqual((await add({ lan_host: '192.168.2.50' })).body.networks, ['192.168.7.0/24']);
  });

  it('follows a thing that got another address, and does not turn a program into one', async () => {
    const { id } = (await add()).body.service;
    assert.strictEqual((await change(id, { lan_host: '192.168.7.77' })).status, 200);
    assert.deepStrictEqual(await shares(), [{ port: 631, host: '192.168.7.77', host_port: 631 }]);
    assert.strictEqual((await change(id, { lan_host: '10.0.0.1' })).body.code, 'outside_home_network');

    const program = await add({ name: 'Web', kind: 'web', port: 80, lan_host: undefined, lan_port: undefined });
    assert.strictEqual(program.status, 201, JSON.stringify(program.body));
    assert.strictEqual((await change(program.body.service.id, { lan_host: '192.168.7.2' })).status, 400);
    assert.strictEqual((await shares()).length, 1);
  });

  it('shows what the device says of a thing, until it is another one', async () => {
    const { id } = (await add()).body.service;
    const web = await add({ name: 'Web', kind: 'web', port: 80, lan_host: undefined, lan_port: undefined });
    const beat = (node, states) =>
      request(app)
        .post('/v4/control/heartbeat')
        .set('Authorization', `Bearer ${node.credential}`)
        .send({ node_id: node.id, lan_shares: states });
    const states = async () => Object.fromEntries((await listed()).map((s) => [s.id, s.lan_state]));
    assert.strictEqual((await states())[id], null);
    const res = await beat(gateway, [
      { port: 631, state: 'no_answer' },
      { port: 80, state: 'answers' },
      { port: 9, state: 'something_new' }
    ]);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(await states(), { [id]: 'no_answer', [web.body.service.id]: null });

    await beat(gateway, [{ port: 631, state: 'port_in_use' }]);
    assert.strictEqual(
      (await change(id, { name: 'Printer' })).body.service.port,
      20000,
      'saving again gives a new port'
    );
    assert.strictEqual((await states())[id], null);
    await change(id, { port: 631 });
    await beat(gateway, [{ port: 631, state: 'no_answer' }]);

    const other = await enrol({});
    await beat(other, [{ port: 631, state: 'answers' }]);
    assert.strictEqual((await states())[id], 'no_answer', 'another device has no say');

    await change(id, { name: 'Printer in the study' });
    assert.strictEqual((await states())[id], 'no_answer');
    await change(id, { lan_host: '192.168.7.77' });
    assert.strictEqual((await states())[id], null);

    // A device that opens its network no longer says nothing about it any more.
    await pool.query("UPDATE nodes SET lan_networks = '{}' WHERE id = $1", [gateway.id]);
    assert.strictEqual((await states())[id], 'not_offered');
    const { lan_host, lan_port } = (await listed()).find((s) => s.id === id);
    const renamed = await change(id, { name: 'Old printer', requestable: false, lan_host, lan_port });
    assert.strictEqual(renamed.status, 200, JSON.stringify(renamed.body));
    assert.strictEqual((await change(id, { lan_host: '192.168.7.78' })).body.code, 'no_home_network');
  });
});
