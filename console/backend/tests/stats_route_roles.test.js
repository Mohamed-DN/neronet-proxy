const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const config = require('../config/env');
const { setupTestDatabase } = require('./helpers/db');
const { createApp } = require('../server');
const { subscribeTopologyEvents, closeValkey } = require('../db/valkey');
const { isVisibleTo } = require('../ws/topologyServer');

// The audit ledger is platform wide, and these routes checked nothing beyond a
// valid session: any user could export every tenant's audit trail, add a SIEM sink
// that would receive every future event, clear every isolation rule on the platform,
// or cut traffic between two nodes of another organisation.

describe('Audit and topology routes check the caller', () => {
  let dbHelper;
  let pool;
  let app;
  let superAdmin;
  let memberA;
  let netAdminA;

  async function token(id, role, orgId) {
    return await issueConsoleTestToken({ sub: id, id, username: id, role, organization_id: orgId });
  }

  async function addUser(id, orgId, orgRole, platformRole = 'user') {
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id)
       VALUES ($1, $1, $2, 'hash', $3, $4)`,
      [id, `${id}@roles.test`, platformRole, orgId]
    );
    if (orgRole) {
      await pool.query(`INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)`, [
        `mem-${id}`,
        id,
        orgId,
        orgRole
      ]);
    }
    return await token(id, platformRole, orgId);
  }

  async function addNode(id, userId, orgId, ip) {
    await pool.query(
      `INSERT INTO nodes (id, user_id, organization_id, name, public_key, overlay_ipv4, overlay_ipv6)
       VALUES ($1, $2, $3, $1, $4, $5, $6)`,
      [id, userId, orgId, `pk-${id}`, `100.64.88.${ip}`, `fd7a:115c:a1e0::88:${ip}`]
    );
  }

  async function count(sql, params = []) {
    return Number((await pool.query(sql, params)).rows[0].n);
  }

  before(async () => {
    dbHelper = await setupTestDatabase();
    pool = dbHelper.pool;
    app = createApp();

    for (const org of ['org-roles-a', 'org-roles-b']) {
      await pool.query(`INSERT INTO organizations (id, name, slug) VALUES ($1, $1, $1)`, [org]);
    }
    superAdmin = await addUser('usr-roles-super', 'org-default', null, 'super-admin');
    memberA = await addUser('usr-roles-member-a', 'org-roles-a', 'member');
    netAdminA = await addUser('usr-roles-netadmin-a', 'org-roles-a', 'network_admin');
    await addUser('usr-roles-owner-b', 'org-roles-b', 'owner');

    await addNode('node-roles-a1', 'usr-roles-netadmin-a', 'org-roles-a', 11);
    await addNode('node-roles-a2', 'usr-roles-netadmin-a', 'org-roles-a', 12);
    await addNode('node-roles-b1', 'usr-roles-owner-b', 'org-roles-b', 21);
    await addNode('node-roles-b2', 'usr-roles-owner-b', 'org-roles-b', 22);
  });

  after(async () => {
    // The link-event test subscribes; an open subscriber keeps the process alive.
    closeValkey();
    if (dbHelper) await dbHelper.cleanup();
  });

  it('refuses the audit ledger export to anyone but the platform super-admin', async () => {
    const member = await request(app).get('/api/audit/export').set('Authorization', `Bearer ${memberA}`);
    assert.strictEqual(member.status, 403);
    assert.strictEqual(member.body.events, undefined);

    const admin = await request(app).get('/api/audit/export').set('Authorization', `Bearer ${superAdmin}`);
    assert.strictEqual(admin.status, 200);
  });

  it('gives the latest proof of a restore to the platform super-admin only', async () => {
    for (const prefix of ['/api/stats', '/api/audit']) {
      const read = (token) =>
        request(app).get(`${prefix}/recovery-proof/latest`).set('Authorization', `Bearer ${token}`);
      assert.strictEqual((await read(memberA)).status, 403);
      assert.strictEqual((await read(netAdminA)).status, 403);
      assert.strictEqual((await read(superAdmin)).status, 200);
    }
  });

  it('refuses to let an ordinary user add or read SIEM sinks', async () => {
    const add = await request(app)
      .post('/api/audit/siem')
      .set('Authorization', `Bearer ${netAdminA}`)
      .send({ name: 'exfil', protocol: 'udp', endpoint: '203.0.113.9:514' });
    assert.strictEqual(add.status, 403);
    assert.strictEqual(await count('SELECT count(*) AS n FROM audit_siem_destinations'), 0);

    const list = await request(app).get('/api/audit/siem').set('Authorization', `Bearer ${memberA}`);
    assert.strictEqual(list.status, 403);
  });

  it('refuses a platform-wide reconnect to anyone but the platform super-admin', async () => {
    await pool.query(
      `INSERT INTO acl_rules (id, priority, source_cidr, destination_cidr, protocol, port_start, port_end, action, description, enabled, organization_id)
       VALUES ('acl-roles-iso', 5, '100.64.88.21/32', '100.64.88.22/32', 'ALL', 0, 65535, 'DROP', 'Node explicit isolation', TRUE, 'org-roles-b')`
    );

    const res = await request(app)
      .post('/api/stats/topology/reconnect-all')
      .set('Authorization', `Bearer ${netAdminA}`);
    assert.strictEqual(res.status, 403);
    assert.strictEqual(await count("SELECT count(*) AS n FROM acl_rules WHERE id = 'acl-roles-iso'"), 1);
  });

  it("refuses to cut a link between another organisation's nodes", async () => {
    const before = await count("SELECT count(*) AS n FROM acl_rules WHERE description = 'Node explicit isolation'");

    const res = await request(app)
      .post('/api/stats/topology/link')
      .set('Authorization', `Bearer ${netAdminA}`)
      .send({ source_node_id: 'node-roles-b1', target_node_id: 'node-roles-b2', is_visible: false });

    assert.strictEqual(res.status, 404);
    assert.strictEqual(
      await count("SELECT count(*) AS n FROM acl_rules WHERE description = 'Node explicit isolation'"),
      before
    );
  });

  it('refuses a plain member, and lets a network admin isolate their own nodes', async () => {
    const member = await request(app)
      .post('/api/stats/topology/link')
      .set('Authorization', `Bearer ${memberA}`)
      .send({ source_node_id: 'node-roles-a1', target_node_id: 'node-roles-a2', is_visible: false });
    assert.strictEqual(member.status, 403);

    const netAdmin = await request(app)
      .post('/api/stats/topology/link')
      .set('Authorization', `Bearer ${netAdminA}`)
      .send({ source_node_id: 'node-roles-a1', target_node_id: 'node-roles-a2', is_visible: false });
    assert.strictEqual(netAdmin.status, 200);
    assert.strictEqual(
      await count(
        `SELECT count(*) AS n FROM acl_rules
          WHERE description = 'Node explicit isolation' AND organization_id = 'org-roles-a'
            AND source_cidr IN ('100.64.88.11/32', '100.64.88.12/32')`
      ),
      2
    );
  });

  // The first match decides: behind a rule that allows, a cut would be recorded and not happen.
  it('puts a cut before an earlier rule that allows the pair, and repeats no rule', async () => {
    await pool.query(
      `INSERT INTO acl_rules (id, priority, source_cidr, destination_cidr, action, enabled, organization_id)
       VALUES ('acl-roles-allow', 3, '100.64.88.11/32', '100.64.88.12/32', 'ACCEPT', TRUE, 'org-roles-a'),
              ('acl-roles-other', 1, '100.64.88.21/32', '100.64.88.22/32', 'ACCEPT', TRUE, 'org-roles-b')`
    );
    const cut = () =>
      request(app)
        .post('/api/stats/topology/link')
        .set('Authorization', `Bearer ${netAdminA}`)
        .send({ source_node_id: 'node-roles-a1', target_node_id: 'node-roles-a2', is_visible: false });
    const isolation = async () =>
      (
        await pool.query(
          `SELECT priority FROM acl_rules
            WHERE description = 'Node explicit isolation' AND organization_id = 'org-roles-a'`
        )
      ).rows.map((r) => Number(r.priority));

    assert.strictEqual((await cut()).status, 200);
    assert.deepStrictEqual(await isolation(), [2, 2]);
    const topology = await request(app).get('/api/stats/topology').set('Authorization', `Bearer ${netAdminA}`);
    const link = topology.body.links.find((l) => [l.source, l.target].sort().join() === 'node-roles-a1,node-roles-a2');
    assert.strictEqual(link.is_visible, false);

    // No number is left before a rule with order 1: refused, and what was there stays.
    await pool.query("UPDATE acl_rules SET priority = 1 WHERE id = 'acl-roles-allow'");
    const refused = await cut();
    assert.strictEqual(refused.status, 409);
    assert.strictEqual(refused.body.code, 'no_free_order');
    assert.deepStrictEqual(await isolation(), [2, 2]);
    await pool.query("DELETE FROM acl_rules WHERE id IN ('acl-roles-allow', 'acl-roles-other')");
  });

  const IN_PAIR = "description = 'Node explicit isolation' AND source_cidr IN ('100.64.88.11/32', '100.64.88.12/32')";
  const link = (token, visible, ends = ['node-roles-a1', 'node-roles-a2']) =>
    request(app)
      .post('/api/stats/topology/link')
      .set('Authorization', `Bearer ${token}`)
      .send({ source_node_id: ends[0], target_node_id: ends[1], is_visible: visible });

  it("an organisation's administrator never removes a platform-wide isolation rule", async () => {
    await pool.query(
      `INSERT INTO acl_rules (id, priority, source_cidr, destination_cidr, action, description, enabled, organization_id)
       VALUES ('acl-roles-platform', 5, '100.64.88.11/32', '100.64.88.12/32', 'DROP', 'Node explicit isolation', TRUE, NULL)`
    );
    assert.strictEqual((await link(netAdminA, true)).status, 200);
    assert.strictEqual(await count(`SELECT count(*) AS n FROM acl_rules WHERE ${IN_PAIR}`), 1);

    assert.strictEqual((await link(superAdmin, true)).status, 200);
    assert.strictEqual(await count(`SELECT count(*) AS n FROM acl_rules WHERE ${IN_PAIR}`), 0);
  });

  it('counts devices without an organisation as the default one', async () => {
    await addNode('node-roles-n1', 'usr-roles-super', null, 31);
    await addNode('node-roles-n2', 'usr-roles-super', null, 32);
    await pool.query(
      `INSERT INTO acl_rules (id, priority, source_cidr, destination_cidr, action, enabled, organization_id)
       VALUES ('acl-roles-default', 4, '100.64.88.31/32', '100.64.88.32/32', 'ACCEPT', TRUE, 'org-default')`
    );
    assert.strictEqual((await link(superAdmin, false, ['node-roles-n1', 'node-roles-n2'])).status, 200);
    const { rows } = await pool.query(
      "SELECT priority, organization_id FROM acl_rules WHERE description = 'Node explicit isolation' AND source_cidr = '100.64.88.31/32'"
    );
    assert.deepStrictEqual(rows, [{ priority: 3, organization_id: 'org-default' }]);
  });

  it('refuses a cut, and its removal, that a saved policy test forbids', async () => {
    const expectation = (verdict) =>
      pool.query(
        `INSERT INTO acl_policy_tests (id, organization_id, source_ip, destination_ip, protocol, port, expect, description, created_by)
         VALUES ('apt-roles', 'org-roles-a', '100.64.88.11', '100.64.88.12', 'TCP', 22, $1, '', 'usr-roles-netadmin-a')
         ON CONFLICT (id) DO UPDATE SET expect = $1`,
        [verdict]
      );
    await pool.query(
      `INSERT INTO acl_rules (id, priority, source_cidr, destination_cidr, action, enabled, organization_id)
       VALUES ('acl-roles-allow', 100, '100.64.88.11/32', '100.64.88.12/32', 'ACCEPT', TRUE, 'org-roles-a')`
    );
    await expectation('ACCEPT');
    const cut = await link(netAdminA, false);
    assert.strictEqual(cut.status, 409);
    assert.strictEqual(cut.body.error, 'policy_tests_failed');
    assert.strictEqual(await count(`SELECT count(*) AS n FROM acl_rules WHERE ${IN_PAIR}`), 0);

    await pool.query("DELETE FROM acl_policy_tests WHERE id = 'apt-roles'");
    assert.strictEqual((await link(netAdminA, false)).status, 200);
    await expectation('DROP');
    assert.strictEqual((await link(netAdminA, true)).body.error, 'policy_tests_failed');
    assert.strictEqual(await count(`SELECT count(*) AS n FROM acl_rules WHERE ${IN_PAIR}`), 2);
    await pool.query("DELETE FROM acl_policy_tests WHERE id = 'apt-roles'");
    await pool.query("DELETE FROM acl_rules WHERE id = 'acl-roles-allow'");
  });

  // The socket sends an event with no organisation to the platform super-admin only,
  // so a link change never reached the organisation whose nodes it was about.
  it("sends a link change to the organisation's network admins", async () => {
    const received = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no TOPOLOGY_LINK_CONFIG_UPDATED event')), 5000);
      subscribeTopologyEvents((event) => {
        if (event && event.event === 'TOPOLOGY_LINK_CONFIG_UPDATED' && event.source_node_id === 'node-roles-a2') {
          clearTimeout(timer);
          resolve(event);
        }
      });
    });

    const res = await request(app)
      .post('/api/stats/topology/link')
      .set('Authorization', `Bearer ${netAdminA}`)
      .send({ source_node_id: 'node-roles-a2', target_node_id: 'node-roles-a1', is_visible: true });
    assert.strictEqual(res.status, 200);

    const event = await received;
    assert.strictEqual(event.organization_id, 'org-roles-a');
    const admin = { id: 'usr-roles-net', role: 'user', organization_id: 'org-roles-a', org_role: 'network_admin' };
    const outsider = { id: 'usr-roles-x', role: 'user', organization_id: 'org-roles-b', org_role: 'owner' };
    assert.strictEqual(isVisibleTo(admin, event), true);
    assert.strictEqual(isVisibleTo(outsider, event), false);
  });

  it("lists only the caller's own organisation's links", async () => {
    await pool.query(
      `INSERT INTO mesh_link_configs (id, source_node_id, target_node_id, mode, is_visible)
       VALUES ('lnk-roles-b', 'node-roles-b1', 'node-roles-b2', 'direct', TRUE)`
    );

    const res = await request(app).get('/api/stats/topology/links').set('Authorization', `Bearer ${memberA}`);
    assert.strictEqual(res.status, 200);
    assert.ok(!res.body.links.some((l) => l.id === 'lnk-roles-b'), 'another organisation’s link must not be listed');
  });
});
