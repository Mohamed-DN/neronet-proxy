const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const config = require('../config/env');
const { setupTestDatabase } = require('./helpers/db');
const { createApp } = require('../server');
const { logAuditEvent } = require('../utils/audit');

// The risk overviews listed every node on the platform, with its name, owner and
// score, to any signed-in user.

describe('Risk overviews are scoped to the caller’s organisation', () => {
  let dbHelper;
  let pool;
  let app;
  let memberA;
  let superAdmin;

  async function token(id, role, orgId) {
    return await issueConsoleTestToken({ sub: id, id, username: id, role, organization_id: orgId });
  }

  before(async () => {
    dbHelper = await setupTestDatabase();
    pool = dbHelper.pool;
    app = createApp();

    await pool.query(
      `INSERT INTO organizations (id, name, slug) VALUES ('org-risk-a', 'A', 'risk-a'), ('org-risk-b', 'B', 'risk-b')`
    );
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES
         ('usr-risk-a', 'riska', 'riska@risk.test', 'hash', 'user', 'org-risk-a'),
         ('usr-risk-b', 'riskb', 'riskb@risk.test', 'hash', 'user', 'org-risk-b')`
    );
    await pool.query(
      `INSERT INTO nodes (id, user_id, organization_id, name, public_key, overlay_ipv4, overlay_ipv6, risk_score) VALUES
         ('node-risk-a', 'usr-risk-a', 'org-risk-a', 'alpha-host', 'pk-risk-a', '100.64.97.1', 'fd7a:115c:a1e0::97:1', 50),
         ('node-risk-b', 'usr-risk-b', 'org-risk-b', 'bravo-secret-host', 'pk-risk-b', '100.64.97.2', 'fd7a:115c:a1e0::97:2', 90)`
    );
    memberA = await token('usr-risk-a', 'user', 'org-risk-a');
    const adminId = (await pool.query("SELECT id FROM users WHERE role = 'super-admin' LIMIT 1")).rows[0].id;
    superAdmin = await token(adminId, 'super-admin', 'org-default');
  });

  after(async () => {
    if (dbHelper) await dbHelper.cleanup();
  });

  for (const path of ['/api/risk/scores', '/api/risk/dashboard', '/api/risk/leaderboard']) {
    it(`${path} shows another organisation's nodes to nobody but the platform super-admin`, async () => {
      const member = await request(app).get(path).set('Authorization', `Bearer ${memberA}`);
      assert.strictEqual(member.status, 200);
      assert.ok(!JSON.stringify(member.body).includes('bravo-secret-host'));
      assert.ok(JSON.stringify(member.body).includes('alpha-host'));

      const admin = await request(app).get(path).set('Authorization', `Bearer ${superAdmin}`);
      assert.ok(JSON.stringify(admin.body).includes('bravo-secret-host'));
    });
  }

  it('/api/risk/summary counts the caller’s organisation only', async () => {
    const res = await request(app).get('/api/risk/summary').set('Authorization', `Bearer ${memberA}`);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.total_nodes, 1);
    const posture = res.body.posture;
    const counted = Object.values(posture).reduce((sum, n) => sum + n, 0);
    assert.strictEqual(counted, 1, `posture counted other organisations' nodes: ${JSON.stringify(posture)}`);
  });

  // A token without an organisation claim used to be scoped to the default
  // organisation. The organisation now comes from the user's record.
  it('takes the organisation from the user record when the token carries none', async () => {
    const noClaim = await issueConsoleTestToken({
      sub: 'usr-risk-a',
      id: 'usr-risk-a',
      username: 'riska',
      role: 'user'
    });
    const res = await request(app).get('/api/risk/scores').set('Authorization', `Bearer ${noClaim}`);
    assert.strictEqual(res.status, 200);
    assert.ok(JSON.stringify(res.body).includes('alpha-host'));
    assert.ok(!JSON.stringify(res.body).includes('bravo-secret-host'));
  });

  describe('shows the devices that /api/nodes shows', () => {
    const PEOPLE = [
      ['member', 'member', 'user', 'standard'],
      ['other', 'member', 'user', 'standard'],
      ['owner', 'owner', 'user', 'standard'],
      ['root', 'owner', 'user', 'root'],
      ['platform', null, 'super-admin', 'standard']
    ];
    const tokens = {};
    const get = (who, path) => request(app).get(path).set('Authorization', `Bearer ${tokens[who]}`);

    before(async () => {
      await pool.query(`INSERT INTO organizations (id, name, slug) VALUES ('org-risk-c', 'C', 'risk-c')`);
      await pool.query(
        `INSERT INTO compartments (id, name, slug, is_hidden, organization_id)
         VALUES ('cmp-risk-hid', 'Hid', 'risk-hid', TRUE, 'org-risk-c')`
      );
      for (const [name, orgRole, role, tier] of PEOPLE) {
        const id = `usr-riskc-${name}`;
        await pool.query(
          `INSERT INTO users (id, username, email, password_hash, role, organization_id)
           VALUES ($1::text, $1::text, $1::text || '@risk.test', 'hash', $2, 'org-risk-c')`,
          [id, role]
        );
        if (orgRole) {
          await pool.query(
            "INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1::text || '-m', $1, 'org-risk-c', $2)",
            [id, orgRole]
          );
        }
        tokens[name] = await issueConsoleTestToken({
          sub: id,
          id,
          username: id,
          role,
          organization_id: 'org-risk-c',
          compartment_access: tier
        });
      }
      for (const [i, [id, owner, compartment]] of [
        ['node-riskc-member', 'usr-riskc-member', null],
        ['node-riskc-owner', 'usr-riskc-owner', null],
        ['node-riskc-hidden', 'usr-riskc-owner', 'cmp-risk-hid']
      ].entries()) {
        await pool.query(
          `INSERT INTO nodes (id, user_id, organization_id, name, public_key, overlay_ipv4, overlay_ipv6, risk_score,
                              is_quarantined, compartment_id)
           VALUES ($1, $2, 'org-risk-c', $1, $1, $3, $4, 90, TRUE, $5)`,
          [id, owner, `100.64.98.${i + 1}`, `fd7a:115c:a1e0::98:${i + 1}`, compartment]
        );
        await logAuditEvent({
          eventType: 'NODE_QUARANTINED',
          organizationId: 'org-risk-c',
          severity: 'critical',
          actorUsername: 'RiskEngine',
          targetId: id,
          targetType: 'node',
          message: id
        });
      }
    });

    for (const [who] of PEOPLE) {
      it(`${who}: lists, counts and events cover the same devices`, async () => {
        const nodes = (await get(who, '/api/nodes?limit=200')).body.nodes;
        const ids = nodes.map((n) => n.id).sort();
        const read = async (path) => {
          const res = await get(who, path);
          assert.strictEqual(res.status, 200, path);
          return res.body;
        };
        const idsOf = (list) => list.map((n) => n.node_id).sort();
        const risky = nodes
          .filter((n) => n.risk_score > 0)
          .map((n) => n.id)
          .sort();

        assert.deepStrictEqual(idsOf((await read('/api/risk/scores')).risk_scores), ids);
        const dashboard = await read('/api/risk/dashboard');
        assert.deepStrictEqual(idsOf(dashboard.nodes), ids);
        assert.strictEqual(dashboard.total_nodes, ids.length);
        assert.deepStrictEqual(idsOf((await read('/api/risk/leaderboard?limit=100')).leaderboard), risky);

        const events = idsOf((await read('/api/risk/events')).events);
        assert.deepStrictEqual(
          events,
          ids.filter((id) => id.startsWith('node-riskc-'))
        );
        const summary = await read('/api/risk/summary');
        assert.strictEqual(summary.total_nodes, ids.length);
        assert.strictEqual(summary.quarantined_nodes, nodes.filter((n) => n.is_quarantined).length);
        assert.strictEqual(summary.active_anomalies_count, events.length);
        assert.strictEqual(
          Object.values(summary.posture).reduce((sum, n) => sum + n, 0),
          ids.length
        );

        for (const id of ['node-riskc-member', 'node-riskc-owner', 'node-riskc-hidden']) {
          const expected = ids.includes(id) ? 200 : 404;
          assert.strictEqual((await get(who, `/api/nodes/${id}`)).status, expected, id);
          for (const path of [`/api/risk/${id}`, `/api/risk/${id}/risk`]) {
            assert.strictEqual((await get(who, path)).status, expected, path);
          }
        }
      });
    }

    it('the platform super-admin reads one organisation with org_id, as in /api/nodes', async () => {
      const { risk_scores: scores } = (await get('platform', '/api/risk/scores?org_id=org-risk-c')).body;
      assert.deepStrictEqual(scores.map((s) => s.id).sort(), ['node-riskc-member', 'node-riskc-owner']);
    });
  });
});
