// ADR 0032, addendum: an app device is a direct client of a mesh exit node, with no gateway in the path.
// The app token with the exit:select scope lists the exits its person may use, chooses or clears one, and
// says whether this device may reach its own local network. The netmap then gives the app the exit as a peer
// that routes 0.0.0.0/0 and ::/0, and gives the exit the app as an exit client. Real database, real routes.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { createApp } = require('../server');
const { settleAuditWrites } = require('../utils/audit');
const NetmapService = require('../services/NetmapService');

const base = '/api/app-auth/app';
const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const hex = () => crypto.randomBytes(32).toString('hex');

describe('ADR 0032 addendum: app devices as direct exit clients', () => {
  let dbHelper;
  let pool;
  let app;
  const org = 'org-appexit';
  const otherOrg = 'org-appexit-other';
  const appToken = () => `nna_${crypto.randomBytes(32).toString('hex')}`;
  const tokenWith = { full: appToken(), plain: appToken(), admin: appToken() };

  async function appNode(id, userId, token, scopes, ip) {
    await pool.query(
      `INSERT INTO nodes (id, organization_id, user_id, name, overlay_ipv4, overlay_ipv6, public_key, role, is_healthy, is_quarantined)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'CLIENT_ORIGIN', TRUE, FALSE)`,
      [id, org, userId, `laptop-${id}`, ip, `fd00:70::${ip.split('.').pop()}`, hex()]
    );
    const epoch = (await pool.query('SELECT console_auth_epoch FROM users WHERE id = $1', [userId])).rows[0]
      .console_auth_epoch;
    await pool.query(
      `INSERT INTO app_sessions (id, user_id, organization_id, installation_public_key, signing_public_key, node_id,
         platform, device_name, scopes, access_hash, access_expires_at, refresh_hash, refresh_expires_at, auth_epoch,
         absolute_expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'linux', 'laptop', $7, $8, NOW() + INTERVAL '1 hour', $9,
         NOW() + INTERVAL '1 day', $10, NOW() + INTERVAL '30 days')`,
      [`ses-${id}`, userId, org, hex(), hex(), id, scopes, sha256(token), sha256(`${token}-refresh`), epoch]
    );
  }

  before(async () => {
    dbHelper = await setupTestDatabase();
    pool = dbHelper.pool;
    app = createApp();
    await pool.query(
      `INSERT INTO organizations (id, name, slug, default_policy) VALUES
         ($1, 'App exit', 'app-exit', 'deny'), ($2, 'App exit other', 'app-exit-other', 'deny')`,
      [org, otherOrg]
    );
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES
         ('usr-ax-admin', 'axadmin', 'axa@exit.local', 'x', 'admin', $1),
         ('usr-ax-member', 'axmember', 'axm@exit.local', 'x', 'user', $1)`,
      [org]
    );
    await pool.query(
      `INSERT INTO nodes (id, organization_id, user_id, name, overlay_ipv4, overlay_ipv6, public_key, role, is_healthy, is_quarantined)
       VALUES ('node-ax-exit-a', $1, 'usr-ax-admin', 'exit-a', '100.64.70.1', 'fd00:70::1', $2, 'EXIT_BRIDGE', TRUE, FALSE),
              ('node-ax-exit-b', $1, 'usr-ax-admin', 'exit-b', '100.64.70.2', 'fd00:70::2', $3, 'HYBRID', TRUE, FALSE),
              ('node-ax-plain', $1, 'usr-ax-admin', 'plain', '100.64.70.3', 'fd00:70::3', $4, 'CLIENT_ORIGIN', TRUE, FALSE),
              ('node-ax-foreign', $5, 'usr-ax-admin', 'foreign', '100.64.70.4', 'fd00:70::4', $6, 'EXIT_BRIDGE', TRUE, FALSE)`,
      [org, hex(), hex(), hex(), otherOrg, hex()]
    );
    await appNode(
      'node-ax-app',
      'usr-ax-member',
      tokenWith.full,
      ['app:self', 'devices:read', 'exit:select'],
      '100.64.70.10'
    );
    await appNode('node-ax-noscope', 'usr-ax-member', tokenWith.plain, ['app:self', 'devices:read'], '100.64.70.11');
    await appNode('node-ax-admin', 'usr-ax-admin', tokenWith.admin, ['app:self', 'exit:select'], '100.64.70.12');
  });

  beforeEach(async () => {
    await pool.query('UPDATE nodes SET exit_node_id = NULL, exit_allow_lan = FALSE, client_allow_lan = FALSE');
    await pool.query('UPDATE organizations SET exit_self_service = FALSE WHERE id = $1', [org]);
    await pool.query("UPDATE nodes SET is_healthy = TRUE, is_quarantined = FALSE WHERE id LIKE 'node-ax-%'");
  });

  after(async () => {
    await dbHelper.cleanup();
  });

  const list = (token) => request(app).get(`${base}/exits`).set(bearer(token));
  const choose = (token, body) => request(app).put(`${base}/exit`).set(bearer(token)).send(body);

  it('lists the exits of the organisation only, and says whether this person may choose', async () => {
    const r = await list(tokenWith.full);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.exits.map((e) => e.node_id).sort(), ['node-ax-exit-a', 'node-ax-exit-b']);
    assert.strictEqual(r.body.can_choose, false);
    assert.strictEqual(r.body.selected, null);
    assert.strictEqual(r.body.allow_lan, false);
    const asAdmin = await list(tokenWith.admin);
    assert.strictEqual(asAdmin.body.can_choose, true);
  });

  it('refuses a token without the exit:select scope', async () => {
    const r = await list(tokenWith.plain);
    assert.strictEqual(r.status, 403);
    assert.strictEqual(r.body.error, 'insufficient_scope');
    assert.strictEqual((await choose(tokenWith.plain, { node_id: 'node-ax-exit-a' })).status, 403);
  });

  it('refuses a person who may not choose, and changes nothing', async () => {
    const r = await choose(tokenWith.full, { node_id: 'node-ax-exit-a' });
    assert.strictEqual(r.status, 403, JSON.stringify(r.body));
    assert.strictEqual(r.body.code, 'exit_not_permitted');
    const row = (await pool.query("SELECT exit_node_id FROM nodes WHERE id = 'node-ax-app'")).rows[0];
    assert.strictEqual(row.exit_node_id, null);
  });

  it('lets a person choose when the organisation allows it, refuses a node that is not an exit of the organisation, and audits', async () => {
    await pool.query('UPDATE organizations SET exit_self_service = TRUE WHERE id = $1', [org]);
    for (const bad of ['node-ax-plain', 'node-ax-foreign', 'node-ax-nothing']) {
      const r = await choose(tokenWith.full, { node_id: bad });
      assert.strictEqual(r.status, 404, `${bad}: ${JSON.stringify(r.body)}`);
      assert.strictEqual(r.body.code, 'no_such_exit');
    }
    const ok = await choose(tokenWith.full, { node_id: 'node-ax-exit-a', allow_lan: true });
    assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
    assert.strictEqual(ok.body.selected.node_id, 'node-ax-exit-a');
    assert.strictEqual(ok.body.allow_lan, true);
    const row = (
      await pool.query("SELECT exit_node_id, client_allow_lan, exit_allow_lan FROM nodes WHERE id = 'node-ax-app'")
    ).rows[0];
    assert.strictEqual(row.exit_node_id, 'node-ax-exit-a');
    assert.strictEqual(row.client_allow_lan, true);
    assert.strictEqual(
      row.exit_allow_lan,
      false,
      'the exit-side LAN is an administrator decision, never set from an app'
    );
    await settleAuditWrites();
    const ev = await pool.query("SELECT message FROM audit_events WHERE event_type = 'APP_EXIT_SET'");
    assert.ok(ev.rows.length >= 1, 'choosing an exit is audited');
    const cleared = await choose(tokenWith.full, { node_id: null });
    assert.strictEqual(cleared.status, 200);
    assert.strictEqual(cleared.body.selected, null);
    assert.strictEqual(
      (await pool.query("SELECT exit_node_id FROM nodes WHERE id = 'node-ax-app'")).rows[0].exit_node_id,
      null
    );
  });

  it('the netmap gives the app the exit as a peer that routes everything, and gives the exit the app', async () => {
    await pool.query('UPDATE organizations SET exit_self_service = TRUE WHERE id = $1', [org]);
    await choose(tokenWith.full, { node_id: 'node-ax-exit-a' });
    const doc = await NetmapService.buildNetmap('node-ax-app');
    const exitPeer = doc.peers.find((p) => p.node_id === 'node-ax-exit-a');
    assert.ok(exitPeer, 'the chosen exit is a peer of the app even though no policy connects them');
    assert.ok(
      exitPeer.allowed_ips.includes('0.0.0.0/0') && exitPeer.allowed_ips.includes('::/0'),
      JSON.stringify(exitPeer.allowed_ips)
    );
    assert.ok(
      !doc.peers.some((p) => p.node_id === 'node-ax-exit-b' && p.allowed_ips.includes('0.0.0.0/0')),
      'only the chosen exit routes everything'
    );

    const exitDoc = await NetmapService.buildNetmap('node-ax-exit-a');
    assert.ok(
      exitDoc.exit_clients && exitDoc.exit_clients.some((c) => c.node_id === 'node-ax-app'),
      JSON.stringify(exitDoc.exit_clients)
    );
    const client = exitDoc.exit_clients.find((c) => c.node_id === 'node-ax-app');
    assert.ok(client.allowed_ips.includes('100.64.70.10/32'));
    assert.ok(
      exitDoc.peers.some((p) => p.node_id === 'node-ax-app'),
      'the exit lists the app as a peer'
    );
    assert.ok(!(await NetmapService.buildNetmap('node-ax-exit-b')).exit_clients, 'an exit nobody chose serves nobody');
    assert.strictEqual(
      doc.use_exit,
      'node-ax-exit-a',
      'the app is told which exit it sends everything through, so its packet filter lets internet traffic into that path'
    );
    assert.ok(!exitDoc.use_exit, 'an exit is not told that it uses an exit');
  });

  it('clearing the exit, a quarantined exit and a person who lost the right all take the full tunnel away', async () => {
    await pool.query('UPDATE organizations SET exit_self_service = TRUE WHERE id = $1', [org]);
    await choose(tokenWith.full, { node_id: 'node-ax-exit-a' });
    await pool.query("UPDATE nodes SET is_quarantined = TRUE WHERE id = 'node-ax-exit-a'");
    let doc = await NetmapService.buildNetmap('node-ax-app');
    assert.ok(!doc.peers.some((p) => p.allowed_ips.includes('0.0.0.0/0')), 'a quarantined exit routes nothing');
    await pool.query("UPDATE nodes SET is_quarantined = FALSE WHERE id = 'node-ax-exit-a'");
    doc = await NetmapService.buildNetmap('node-ax-app');
    assert.ok(doc.peers.some((p) => p.allowed_ips.includes('0.0.0.0/0')));
    await pool.query('UPDATE organizations SET exit_self_service = FALSE WHERE id = $1', [org]);
    doc = await NetmapService.buildNetmap('node-ax-app');
    assert.ok(
      !doc.peers.some((p) => p.allowed_ips.includes('0.0.0.0/0')),
      'the person no longer has the right: the netmap stops giving the exit'
    );
    assert.ok(
      !(await NetmapService.buildNetmap('node-ax-exit-a')).exit_clients,
      'and the exit stops accepting the app'
    );
  });

  it('an exit that stopped answering leaves the netmap like any unhealthy peer; the choice stays, so the app fails closed', async () => {
    await pool.query('UPDATE organizations SET exit_self_service = TRUE WHERE id = $1', [org]);
    await choose(tokenWith.full, { node_id: 'node-ax-exit-a' });
    await pool.query("UPDATE nodes SET is_healthy = FALSE WHERE id = 'node-ax-exit-a'");
    const doc = await NetmapService.buildNetmap('node-ax-app');
    assert.ok(!doc.peers.some((p) => p.allowed_ips.includes('0.0.0.0/0')));
    const r = await list(tokenWith.full);
    assert.strictEqual(
      r.body.selected.node_id,
      'node-ax-exit-a',
      'the choice is not forgotten because the exit is down'
    );
    assert.strictEqual(r.body.selected.online, false);
  });

  it('a profile device or a plain mesh node is not touched by any of this', async () => {
    const doc = await NetmapService.buildNetmap('node-ax-plain');
    assert.ok(!doc.peers.some((p) => p.allowed_ips.includes('0.0.0.0/0')));
    assert.ok(!doc.exit_clients);
  });
});
