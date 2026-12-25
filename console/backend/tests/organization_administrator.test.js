// Who runs an organisation runs its network: services, homes, decoys, rules, gateways and NeroDrop, and no other's.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { settleAuditWrites } = require('../utils/audit');
const { createApp } = require('../server');

const HOME = '192.168.1.0/24';

describe('the administrator of an organisation', () => {
  let db;
  let pool;
  let app;
  const as = {};
  const send = (who, method, path, body) => request(app)[method](`/api${path}`).set(as[who]).send(body);

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    for (const [n, org] of ['org-ours', 'org-theirs'].entries()) {
      await pool.query(`INSERT INTO organizations (id, name, slug, default_policy) VALUES ($1, $1, $1, 'open')`, [org]);
      for (const role of ['owner', 'admin', 'network_admin', 'auditor', 'member']) {
        const id = `${org}-${role}`;
        // On the installation they are nobody in particular: the membership alone makes them what they are.
        await pool.query(
          `INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $1, $1, 'x', 'user', $2)`,
          [id, org]
        );
        await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $1, $2, $3)', [
          id,
          org,
          role
        ]);
        const token = await issueConsoleTestToken({ sub: id, id, username: id, role: 'user', organization_id: org });
        as[id] = { Authorization: `Bearer ${token}` };
      }
      await pool.query(
        `INSERT INTO nodes (id, organization_id, name, overlay_ipv4, overlay_ipv6, public_key, role, is_healthy, user_id,
                            node_capabilities, lan_whole, lan_networks)
         VALUES ($1, $2, $1, $3, $4, $5, 'CLIENT_ORIGIN', TRUE, $6, '{lan-network-v1,decoy-v1,name-filter-v1}', TRUE, $7)`,
        [
          `${org}-node`,
          org,
          `100.64.70.${n + 1}`,
          `fd00:70::${n + 1}`,
          crypto.randomBytes(32).toString('hex'),
          `${org}-owner`,
          [HOME]
        ]
      );
    }
  });

  after(async () => {
    await settleAuditWrites();
    if (db) await db.cleanup();
  });

  const rule = { source_cidr: '100.64.70.1/32', destination_cidr: '100.64.70.9/32', protocol: 'TCP', action: 'DROP' };
  /** Everything that only an administrator may change, on the device of an organisation. */
  const changes = (org) => [
    ['post', '/services', { node_id: `${org}-node`, name: 'Photos', kind: 'web', port: 2342 }],
    ['post', '/services', { node_id: `${org}-node`, name: 'Casa', kind: 'network', lan_network: HOME }],
    ['post', '/decoys', { node_id: `${org}-node`, kind: 'ssh' }],
    ['put', '/devices/gateway', { node_id: `${org}-node`, endpoint: 'gw.example:51820' }],
    ['put', `/name-filter/devices/${org}-node`, { mode: 'own', resolver: '192.168.1.5' }]
  ];

  it('changes the network of their own organisation', async () => {
    for (const who of ['org-ours-owner', 'org-ours-admin']) {
      for (const [method, path, body] of [
        ...changes('org-ours'),
        ['post', '/acl/rules', rule],
        ['put', '/acl/default-policy', { default_policy: 'open' }],
        ['put', '/devices/exit-policy', { self_service: false }],
        ['put', '/drop/policy', { enabled: true }],
        ['put', '/name-filter', { lists: ['danger'], exceptions: ['shop.example'] }]
      ]) {
        const res = await send(who, method, path, body);
        assert.ok(res.status < 300, `${who} ${path}: ${res.status} ${JSON.stringify(res.body)}`);
      }
      await pool.query("DELETE FROM services WHERE organization_id = 'org-ours'");
      await pool.query("DELETE FROM decoys WHERE organization_id = 'org-ours'");
    }
  });

  it('is told apart from everybody else in it', async () => {
    for (const role of ['network_admin', 'auditor', 'member']) {
      for (const [method, path, body] of [...changes('org-ours'), ['post', '/acl/rules', rule]]) {
        const res = await send(`org-ours-${role}`, method, path, body);
        assert.deepStrictEqual([res.status, res.body.code], [403, 'administrators_only'], `${role} ${path}`);
      }
    }
  });

  it('chooses where the devices of their own organisation go out', async () => {
    const phone = 'org-ours-phone';
    await pool.query(
      `INSERT INTO nodes (id, organization_id, name, overlay_ipv4, overlay_ipv6, public_key, role, user_id, device_kind)
       VALUES ($1, 'org-ours', $1, '100.64.70.50', 'fd00:70::50', $2, 'CLIENT_ORIGIN', 'org-ours-member', 'profile')`,
      [phone, crypto.randomBytes(32).toString('hex')]
    );
    const choose = async (who) => {
      const res = await send(who, 'put', `/devices/${phone}/exit`, { exit_node_id: null, allow_lan: true });
      return res.status;
    };
    assert.strictEqual(await choose('org-ours-owner'), 200);
    assert.strictEqual(await choose('org-ours-admin'), 200);
    assert.strictEqual(await choose('org-ours-member'), 403);
    assert.strictEqual(await choose('org-theirs-owner'), 404);
  });

  it('touches nothing of another organisation', async () => {
    for (const [method, path, body] of changes('org-ours')) {
      const res = await send('org-theirs-owner', method, path, body);
      assert.strictEqual(res.status, 404, `${path}: ${JSON.stringify(res.body)}`);
    }
    const made = await send('org-ours-owner', 'post', '/services', changes('org-ours')[1][2]);
    const service = `/services/${made.body.service.id}`;
    const { body: ours } = await send('org-ours-owner', 'post', '/acl/rules', rule);
    const decoy = await send('org-ours-owner', 'post', '/decoys', changes('org-ours')[2][2]);
    for (const [method, path, body] of [
      ['put', service, { name: 'Mine' }],
      ['post', `${service}/access`, { subject: 'user', id: 'org-theirs-owner', minutes: null }],
      ['post', `${service}/devices`, { node_id: 'org-theirs-node' }],
      ['delete', service],
      ['delete', `/decoys/${decoy.body.decoy.id}`],
      ['put', `/acl/rules/${ours.rule.id}`, { action: 'ACCEPT' }],
      ['delete', `/acl/rules/${ours.rule.id}`],
      ['put', '/devices/gateways/org-ours-node/default', {}],
      ['delete', '/devices/gateways/org-ours-node']
    ]) {
      const res = await send('org-theirs-owner', method, path, body);
      assert.strictEqual(res.status, 404, `${method} ${path}: ${JSON.stringify(res.body)}`);
    }
    // Naming another organisation, or all of them, is not heard.
    for (const organization_id of ['org-ours', null]) {
      const { body } = await send('org-theirs-admin', 'post', '/acl/rules', { ...rule, organization_id });
      assert.strictEqual(body.rule.organization_id, 'org-theirs');
    }
    // What belongs to the installation stays with who runs it.
    for (const [method, path] of [
      ['get', '/users'],
      ['put', '/privacy'],
      ['post', '/organizations']
    ]) {
      assert.strictEqual((await send('org-ours-owner', method, path, {})).status, 403, path);
    }
  });

  it('is one no longer when the membership says so', async () => {
    await pool.query("UPDATE memberships SET role = 'member' WHERE id = 'org-ours-admin'");
    assert.strictEqual((await send('org-ours-admin', 'post', '/acl/rules', rule)).status, 403);
  });
});
