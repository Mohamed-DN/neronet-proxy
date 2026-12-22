const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const config = require('../config/env');
const { setupTestDatabase } = require('./helpers/db');
const { createApp } = require('../server');

describe('WP-407: Visual ACL Rule Editor, Policy Routing & Organization Default Policy', () => {
  let dbHelper;
  let pool;
  let app;

  const orgId = 'org-acl-enterprise';
  const superAdminId = 'usr-acl-superadmin';
  const standardUserId = 'usr-acl-standard';

  let superAdminToken;
  let standardToken;
  let orgAdminToken;
  let testNodeId = 'node-acl-preview-1';
  let createdRuleId;

  before(async () => {
    dbHelper = await setupTestDatabase();
    pool = dbHelper.pool;
    app = createApp();

    // 1. Create Organization
    await pool.query(`
      INSERT INTO organizations (id, name, slug, default_policy)
      VALUES ('${orgId}', 'Enterprise Net Org', 'enterprise-net-org', 'open')
      ON CONFLICT (id) DO NOTHING;
    `);

    // 2. Create Superadmin User and Standard User
    await pool.query(`
      INSERT INTO users (id, username, email, password_hash, role, organization_id)
      VALUES
        ('${superAdminId}', 'aclsuperadmin', 'admin@enterprise.local', 'fakehash', 'super-admin', '${orgId}'),
        ('${standardUserId}', 'aclregular', 'user@enterprise.local', 'fakehash', 'user', '${orgId}'),
        ('usr-acl-orgadmin', 'aclorgadmin', 'orgadmin@enterprise.local', 'fakehash', 'user', '${orgId}')
      ON CONFLICT (id) DO NOTHING;
    `);
    // The policy reads are for the people who run the organisation, not for plain members.
    await pool.query(
      `INSERT INTO memberships (id, user_id, organization_id, role)
       VALUES ('mem-acl-orgadmin', 'usr-acl-orgadmin', $1, 'admin') ON CONFLICT (id) DO NOTHING`,
      [orgId]
    );

    // 3. Create Node for compilation preview testing
    await pool.query(`
      INSERT INTO nodes (id, organization_id, user_id, name, overlay_ipv4, overlay_ipv6, public_key, role, is_healthy, is_quarantined)
      VALUES
        ('${testNodeId}', '${orgId}', '${superAdminId}', 'HQ Core Gateway', '100.64.10.1', 'fd00:beef::10:1', 'TestPubKey1111111111111111111111111111111111=', 'RELAY', TRUE, FALSE),
        ('node-peer-2', '${orgId}', '${superAdminId}', 'Branch Edge 2', '100.64.10.2', 'fd00:beef::10:2', 'TestPubKey2222222222222222222222222222222222=', 'CLIENT_ORIGIN', TRUE, FALSE)
      ON CONFLICT (id) DO NOTHING;
    `);

    superAdminToken = await issueConsoleTestToken({
      sub: superAdminId,
      id: superAdminId,
      username: 'aclsuperadmin',
      role: 'super-admin',
      organization_id: orgId
    });

    standardToken = await issueConsoleTestToken({
      sub: standardUserId,
      id: standardUserId,
      username: 'aclregular',
      role: 'user',
      organization_id: orgId
    });

    orgAdminToken = await issueConsoleTestToken({
      sub: 'usr-acl-orgadmin',
      id: 'usr-acl-orgadmin',
      username: 'aclorgadmin',
      role: 'user',
      organization_id: orgId
    });
  });

  after(async () => {
    if (dbHelper) await dbHelper.cleanup();
  });

  it('0. a plain member is refused the policy reads', async () => {
    for (const [method, path] of [
      ['get', '/api/acl/rules'],
      ['get', '/api/acl/default-policy'],
      ['get', '/api/acl/tests']
    ]) {
      const res = await request(app)[method](path).set('Authorization', `Bearer ${standardToken}`);
      assert.strictEqual(res.status, 403, path);
    }
  });

  it('1. GET /api/acl/rules returns empty rules list and reports mesh is open', async () => {
    const res = await request(app).get('/api/acl/rules').set('Authorization', `Bearer ${orgAdminToken}`);

    assert.strictEqual(res.status, 200);
    assert.ok(Array.isArray(res.body.rules));
    assert.strictEqual(typeof res.body.epoch, 'number');
    assert.strictEqual(res.body.policy_is_open, true);
  });

  it('2. POST /api/acl/rules rejects invalid CIDRs with 400', async () => {
    const res = await request(app).post('/api/acl/rules').set('Authorization', `Bearer ${superAdminToken}`).send({
      source_cidr: 'not-a-valid-cidr',
      destination_cidr: '100.64.0.0/16',
      protocol: 'TCP',
      port_start: 80,
      port_end: 443,
      action: 'ACCEPT'
    });

    assert.strictEqual(res.status, 400);
    assert.ok(res.body.error);
  });

  it('2b. port ranges are stored as sent, and one that covers no port is refused', async () => {
    const send = (ports) =>
      request(app)
        .post('/api/acl/rules')
        .set('Authorization', `Bearer ${superAdminToken}`)
        .send({
          source_cidr: '10.9.0.0/24',
          destination_cidr: '10.8.0.0/24',
          protocol: 'TCP',
          action: 'ACCEPT',
          ...ports
        });
    for (const [first, last] of [
      [443, 443],
      [0, 65535]
    ]) {
      const res = await send({ port_start: first, port_end: last });
      assert.strictEqual(res.status, 201);
      const { id } = res.body.rule;
      const row = await pool.query('SELECT port_start, port_end FROM acl_rules WHERE id = $1', [id]);
      assert.deepStrictEqual(row.rows, [{ port_start: first, port_end: last }]);
      await pool.query('DELETE FROM acl_rules WHERE id = $1', [id]);
    }
    const refused = await send({ port_start: 443, port_end: 80 });
    assert.strictEqual(refused.status, 400);
    assert.match(refused.body.error, /port_start is above port_end/);
  });

  it('3. POST /api/acl/rules successfully creates a zero-trust rule and advances epoch', async () => {
    const res = await request(app).post('/api/acl/rules').set('Authorization', `Bearer ${superAdminToken}`).send({
      priority: 50,
      source_cidr: '100.64.10.0/24',
      destination_cidr: '100.64.0.0/16',
      protocol: 'TCP',
      port_start: 443,
      port_end: 443,
      action: 'ACCEPT',
      description: 'Allow HTTPS traffic between branches'
    });

    assert.strictEqual(res.status, 201);
    assert.ok(res.body.rule);
    assert.strictEqual(res.body.rule.action, 'ACCEPT');
    assert.strictEqual(res.body.rule.protocol, 'TCP');
    assert.strictEqual(res.body.rule.priority, 50);
    createdRuleId = res.body.rule.id;
    assert.ok(createdRuleId);
  });

  it('4. PUT /api/acl/rules/:id updates rule attributes', async () => {
    const res = await request(app)
      .put(`/api/acl/rules/${createdRuleId}`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        priority: 25,
        action: 'DROP',
        description: 'Block HTTPS traffic during maintenance'
      });

    assert.strictEqual(res.status, 200);
    assert.ok(res.body.rule);
    assert.strictEqual(res.body.rule.priority, 25);
    assert.strictEqual(res.body.rule.action, 'DROP');
    assert.strictEqual(res.body.rule.description, 'Block HTTPS traffic during maintenance');
  });

  it('5. GET /api/acl/default-policy retrieves organization default policy', async () => {
    const res = await request(app).get('/api/acl/default-policy').set('Authorization', `Bearer ${orgAdminToken}`);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.organization_id, orgId);
    assert.strictEqual(res.body.default_policy, 'open');
  });

  it('6. PUT /api/acl/default-policy toggles policy to zero-trust deny', async () => {
    const res = await request(app)
      .put('/api/acl/default-policy')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ default_policy: 'deny' });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.default_policy, 'deny');

    const verify = await request(app).get('/api/acl/default-policy').set('Authorization', `Bearer ${orgAdminToken}`);
    assert.strictEqual(verify.body.default_policy, 'deny');
  });

  it('7. POST /api/acl/simulate evaluates packet against active rule and returns DROP verdict', async () => {
    const res = await request(app).post('/api/acl/simulate').set('Authorization', `Bearer ${orgAdminToken}`).send({
      source_ip: '100.64.10.1',
      destination_ip: '100.64.10.2',
      protocol: 'TCP',
      port: 443
    });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.verdict, 'DROP');
    assert.ok(res.body.matched_rule);
    assert.strictEqual(res.body.matched_rule.id, createdRuleId);
  });

  it('8. POST /api/acl/simulate evaluates unmatched packet against default deny policy', async () => {
    const res = await request(app).post('/api/acl/simulate').set('Authorization', `Bearer ${orgAdminToken}`).send({
      source_ip: '10.0.0.1',
      destination_ip: '10.0.0.2',
      protocol: 'UDP',
      port: 53
    });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.verdict, 'DROP');
    assert.strictEqual(res.body.matched_rule, null);
    assert.ok(res.body.reason.includes('DENY'));
  });

  it('9. POST /api/acl/preview compiles preview for target node with candidate rule without persisting', async () => {
    const res = await request(app)
      .post('/api/acl/preview')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        node_id: testNodeId,
        candidate_rule: {
          priority: 10,
          source_cidr: '100.64.0.0/10',
          destination_cidr: '100.64.0.0/10',
          protocol: 'UDP',
          port_start: 51820,
          port_end: 51820,
          action: 'ACCEPT'
        }
      });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.node_id, testNodeId);
    assert.strictEqual(res.body.is_preview, true);
    assert.ok(Array.isArray(res.body.inbound_rules));
    assert.ok(Array.isArray(res.body.outbound_rules));
  });

  it('10. DELETE /api/acl/rules/:id deletes the rule; the deny default then leaves the mesh closed', async () => {
    const res = await request(app)
      .delete(`/api/acl/rules/${createdRuleId}`)
      .set('Authorization', `Bearer ${superAdminToken}`);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.deleted, createdRuleId);
    // Test 6 set this organisation's default policy to deny. With no rule left the
    // default decides, and deny is not open.
    assert.strictEqual(res.body.policy_is_open, false);

    const listRes = await request(app).get('/api/acl/rules').set('Authorization', `Bearer ${orgAdminToken}`);
    assert.strictEqual(listRes.body.rules.length, 0);
  });
});
