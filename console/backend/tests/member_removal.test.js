const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const request = require('supertest');

const FLEET_TOKEN = crypto.randomBytes(24).toString('hex');
process.env.SOVEREIGN_REGISTRATION_TOKEN = FLEET_TOKEN;

const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { settleAuditWrites } = require('../utils/audit');
const { createApp } = require('../server');
const { nodeKey, register } = require('./helpers/nodeEnrolment');
const DeviceAdmission = require('../services/DeviceAdmission');

/** A person removed from an organisation keeps nothing there that works, and the network does not stop with them. */
describe('Removing a member', () => {
  let helper;
  let pool;
  let app;
  let owner;

  const as = (token, method, path, body) =>
    request(app)[method](path).set('Authorization', `Bearer ${token}`).send(body);

  async function organisation(id) {
    await pool.query(
      "INSERT INTO organizations (id, name, slug, default_policy) VALUES ($1::text, $1::text, $1::text, 'open')",
      [id]
    );
  }

  async function join(id, role, org) {
    await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
      `mem-${id}-${org}`,
      id,
      org,
      role
    ]);
  }

  async function person(id, role, home = 'org-rm') {
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id)
       VALUES ($1::text, $1::text, $1::text || '@example.test', 'x', 'user', $2)`,
      [id, home]
    );
    await join(id, role, home);
    return issueConsoleTestToken(
      { id, username: id, role: 'user', organization_id: home, org_role: role },
      { expiresIn: '15m' }
    );
  }

  /** A running device of `userId`. */
  async function device(userId, org = 'org-rm', role = 'CLIENT_ORIGIN') {
    const key = nodeKey();
    const body = { public_key_hex: key, role: 'CLIENT_ORIGIN', endpoints: [], capability: { enabled: true } };
    const res = await register(app, body, { token: FLEET_TOKEN });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const id = res.body.assigned_node_id;
    await pool.query('UPDATE nodes SET user_id = $2, organization_id = $3, role = $4 WHERE id = $1', [
      id,
      userId,
      org,
      role
    ]);
    return { id, key, credential: res.body.credential };
  }
  const beat = async (node) =>
    (await as(node.credential, 'post', '/v4/control/heartbeat', { node_id: node.id })).status;
  const user = async (id) => (await pool.query('SELECT * FROM users WHERE id = $1', [id])).rows[0];
  const remove = (id, token = owner) => as(token, 'delete', `/api/organizations/org-rm/members/${id}`);

  before(async () => {
    helper = await setupTestDatabase();
    pool = helper.pool;
    app = createApp();
    await organisation('org-rm');
    await organisation('org-rm-other');
    owner = await person('rm-owner', 'owner');
  });

  after(async () => {
    if (helper) await helper.cleanup();
  });

  it('cuts off their devices, sessions, keys and invitations', async () => {
    const token = await person('rm-admin', 'admin');
    const laptop = await device('rm-admin');
    const colleague = await device('rm-owner');
    const key = (await as(token, 'post', '/api/preauth-keys', { pre_approved: true })).body;
    assert.ok(key.secret);
    const invited = await as(token, 'post', '/api/organizations/org-rm/invitations', { role: 'member' });
    assert.strictEqual(invited.status, 201, JSON.stringify(invited.body));
    assert.strictEqual(await beat(laptop), 200);

    const res = await remove('rm-admin');
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(res.body.held, [laptop.id]);

    assert.strictEqual(await beat(laptop), 403);
    assert.strictEqual(await beat(colleague), 200, 'nobody else loses anything');
    assert.strictEqual((await as(token, 'get', '/api/nodes')).status, 401);
    assert.strictEqual((await user('rm-admin')).status, 'suspended');
    const used = await register(app, {
      public_key_hex: nodeKey(),
      role: 'CLIENT_ORIGIN',
      endpoints: [],
      preauth_key: key.secret
    });
    assert.ok([401, 403].includes(used.status), JSON.stringify(used.body));
    const left = await pool.query("SELECT 1 FROM invitations WHERE created_by = 'rm-admin' AND revoked_at IS NULL");
    assert.strictEqual(left.rowCount, 0);
  });

  it('does not cross an administrator who is changing one of their devices', async () => {
    await person('usr-crossed', 'member');
    const node = await device('usr-crossed');
    const admin = await pool.connect();
    try {
      await admin.query('BEGIN');
      await admin.query('SELECT 1 FROM nodes WHERE id = $1 FOR UPDATE', [node.id]);
      const removal = remove('usr-crossed').then((res) => res.status);
      // Past the second after which PostgreSQL looks for a deadlock, so that this side would be the one it ends.
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await admin.query("UPDATE mesh_epochs SET epoch = epoch + 1 WHERE name = 'acl'");
      await admin.query('COMMIT');
      assert.strictEqual(await removal, 200);
    } finally {
      await admin.query('ROLLBACK');
      admin.release();
    }
  });

  it('keeps the machines others depend on and gives them to an owner', async () => {
    await person('rm-installer', 'admin');
    const exit = await device('rm-installer', 'org-rm', 'EXIT_BRIDGE');
    const gateway = await device('rm-installer');
    await pool.query("UPDATE nodes SET profile_gateway_endpoint = 'gw.example.test:51820' WHERE id = $1", [gateway.id]);
    const res = await remove('rm-installer');
    assert.deepStrictEqual(res.body.kept.toSorted(), [exit.id, gateway.id].toSorted());
    assert.deepStrictEqual(res.body.held, []);
    for (const node of [exit, gateway]) {
      assert.strictEqual(await beat(node), 200);
      const { user_id: now } = (await pool.query('SELECT user_id FROM nodes WHERE id = $1', [node.id])).rows[0];
      assert.strictEqual(now, 'rm-owner');
    }
  });

  it('leaves what they have in another organisation, and moves them there', async () => {
    await person('rm-two', 'member');
    await join('rm-two', 'member', 'org-rm-other');
    const here = await device('rm-two');
    const there = await device('rm-two', 'org-rm-other');
    const res = await remove('rm-two');
    assert.strictEqual(res.body.account_suspended, false);
    assert.strictEqual(await beat(here), 403);
    assert.strictEqual(await beat(there), 200);
    const now = await user('rm-two');
    assert.deepStrictEqual([now.status, now.organization_id], ['active', 'org-rm-other']);
  });

  it('lets them back in when they are added again, but not past a suspension someone decided', async () => {
    await person('rm-back', 'member');
    const laptop = await device('rm-back');
    await remove('rm-back');
    const add = (id) => as(owner, 'post', '/api/organizations/org-rm/members', { user_id: id, role: 'member' });
    const added = await add('rm-back');
    assert.strictEqual(added.status, 201, JSON.stringify(added.body));
    assert.strictEqual((await user('rm-back')).status, 'active');
    assert.strictEqual(await beat(laptop), 403, 'the device still waits for an administrator');
    assert.strictEqual((await as(owner, 'post', `/api/nodes/${laptop.id}/approve`)).status, 200);
    assert.strictEqual(await beat(laptop), 200);

    await person('rm-bad', 'member');
    await pool.query("UPDATE users SET status = 'suspended' WHERE id = 'rm-bad'");
    await remove('rm-bad');
    await add('rm-bad');
    assert.strictEqual((await user('rm-bad')).status, 'suspended');
  });

  /** What a restart does: the same key again, with the pre-auth key that is still in the configuration. */
  const restart = (node, more = {}) =>
    register(app, { public_key_hex: node.key, role: 'CLIENT_ORIGIN', endpoints: [], ...more });

  it('is not undone by opening the account alone, which would then work nowhere and be in no list', async () => {
    await person('rm-alone', 'member');
    await person('rm-root', 'owner', 'org-rm-other');
    await pool.query("UPDATE users SET role = 'super-admin' WHERE id = 'rm-root'");
    const root = await issueConsoleTestToken(
      { id: 'rm-root', username: 'rm-root', role: 'super-admin', organization_id: 'org-rm-other' },
      { expiresIn: '15m' }
    );
    const open = () => as(root, 'put', '/api/users/rm-alone', { status: 'active' });
    const listed = async () =>
      (await as(owner, 'get', '/api/organizations/org-rm/removed-members')).body.removed.some(
        (m) => m.user_id === 'rm-alone'
      );
    assert.strictEqual((await remove('rm-alone')).status, 200);
    const refused = await open();
    assert.deepStrictEqual([refused.status, refused.body.code], [409, 'removed']);
    assert.deepStrictEqual([(await user('rm-alone')).status, await listed()], ['suspended', true]);

    // A block of the platform on top is lifted, and the person still waits to be put back.
    assert.strictEqual((await as(root, 'put', '/api/users/rm-alone', { status: 'suspended' })).status, 200);
    const lifted = await open();
    assert.deepStrictEqual([lifted.status, lifted.body.user.status], [200, 'suspended']);
    assert.strictEqual(await listed(), true);
    const back = await as(owner, 'post', '/api/organizations/org-rm/members', { user_id: 'rm-alone' });
    assert.strictEqual(back.status, 201, JSON.stringify(back.body));
    assert.deepStrictEqual([(await user('rm-alone')).status, await listed()], ['active', false]);
  });

  it('a machine that was kept starts again with the pre-auth key of the person who left', async () => {
    const token = await person('rm-keyed', 'admin');
    const { secret } = (await as(token, 'post', '/api/preauth-keys', { pre_approved: true, is_reusable: true })).body;
    const node = { key: nodeKey() };
    const first = await restart(node, { preauth_key: secret });
    assert.strictEqual(first.status, 200, JSON.stringify(first.body));
    node.id = first.body.assigned_node_id;
    await pool.query("UPDATE nodes SET role = 'RELAY' WHERE id = $1", [node.id]);
    assert.deepStrictEqual((await remove('rm-keyed')).body.kept, [node.id]);
    const again = await restart(node, { preauth_key: secret });
    assert.strictEqual(again.status, 200, JSON.stringify(again.body));
    const stranger = await restart({ key: nodeKey() }, { preauth_key: secret });
    assert.strictEqual(stranger.status, 401, 'the key itself is worth nothing any more');
  });

  it('a device approved after its owner left passes to who approved it, and can start again', async () => {
    await person('rm-left', 'member');
    const laptop = await device('rm-left');
    await remove('rm-left');
    assert.strictEqual((await as(owner, 'post', `/api/nodes/${laptop.id}/approve`)).status, 200);
    const again = await restart(laptop);
    assert.strictEqual(again.status, 200, JSON.stringify(again.body));
    const { user_id: now } = (await pool.query('SELECT user_id FROM nodes WHERE id = $1', [laptop.id])).rows[0];
    assert.strictEqual(now, 'rm-owner');
  });

  it("the same when it is approved on the command line, and with the old owner's key still in its configuration", async () => {
    const token = await person('rm-paused', 'admin');
    const { secret } = (await as(token, 'post', '/api/preauth-keys', { pre_approved: true, is_reusable: true })).body;
    const node = { key: nodeKey() };
    node.id = (await restart(node, { preauth_key: secret })).body.assigned_node_id;
    await pool.query("UPDATE users SET status = 'suspended' WHERE id = 'rm-paused'");
    await pool.query("UPDATE nodes SET admission_hold = 'pending_approval' WHERE id = $1", [node.id]);
    await DeviceAdmission.decide(node.id, 'approve', { id: null, username: 'command line' }, null);
    const again = await restart(node, { preauth_key: secret });
    assert.strictEqual(again.status, 200, JSON.stringify(again.body));
    const { user_id: now } = (await pool.query('SELECT user_id FROM nodes WHERE id = $1', [node.id])).rows[0];
    assert.strictEqual(now, 'rm-owner');
  });

  it('machines go to someone active, or the person is not removed', async () => {
    await organisation('org-rm-ownerless');
    await person('rm-solo', 'admin', 'org-rm-ownerless');
    const boss = await issueConsoleTestToken(
      { id: 'usr-admin', username: 'admin', role: 'super-admin' },
      { expiresIn: '15m' }
    );
    const exit = await device('rm-solo', 'org-rm-ownerless', 'EXIT_BRIDGE');
    const self = await issueConsoleTestToken(
      { id: 'rm-solo', username: 'rm-solo', role: 'user', organization_id: 'org-rm-ownerless', org_role: 'admin' },
      { expiresIn: '15m' }
    );
    const path = '/api/organizations/org-rm-ownerless/members/rm-solo';
    const refused = await as(self, 'delete', path);
    assert.deepStrictEqual([refused.status, refused.body.code], [409, 'no_active_owner']);
    assert.strictEqual(await beat(exit), 200);
    assert.strictEqual((await as(boss, 'delete', path)).status, 200);
    assert.strictEqual((await restart(exit)).status, 200);
  });

  it('nobody can take in, and so sign out, a person who is in use elsewhere', async () => {
    const token = await person('rm-foreign', 'owner', 'org-rm-other');
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role)
       VALUES ('rm-fresh', 'rm-fresh', 'fresh@example.test', 'x', 'user'),
              ('rm-used', 'rm-used', 'used@example.test', 'x', 'user')`
    );
    await issueConsoleTestToken({ id: 'rm-used', username: 'rm-used', role: 'user' }, { expiresIn: '15m' });
    await device('rm-used', 'org-default');
    const add = (id) => as(owner, 'post', '/api/organizations/org-rm/members', { user_id: id, role: 'member' });
    for (const id of ['rm-foreign', 'rm-used', 'usr-admin']) {
      const res = await add(id);
      assert.deepStrictEqual([res.status, res.body.code], [409, 'belongs_elsewhere'], id);
    }
    assert.strictEqual((await add('rm-fresh')).status, 201);

    // A platform administrator can put someone in two organisations; leaving one does not touch the other.
    await join('rm-foreign', 'member', 'org-rm');
    assert.strictEqual((await remove('rm-foreign')).status, 200);
    assert.strictEqual((await as(token, 'get', '/api/nodes')).status, 200, 'still signed in at the other organisation');
  });

  it('lets only an owner remove an owner, and changes nothing for an administrator who tries', async () => {
    const admin = await person('rm-ambitious', 'admin');
    const second = await person('rm-second', 'owner');
    const exit = await device('rm-second', 'org-rm', 'EXIT_BRIDGE');
    const refused = await remove('rm-second', admin);
    assert.deepStrictEqual([refused.status, refused.body.code], [403, 'owner_only']);
    const role = async (id) =>
      (await pool.query("SELECT role FROM memberships WHERE user_id = $1 AND organization_id = 'org-rm'", [id])).rows[0]
        ?.role;
    assert.strictEqual(await role('rm-second'), 'owner');
    assert.strictEqual((await user('rm-second')).status, 'active');
    const { user_id: keeper } = (await pool.query('SELECT user_id FROM nodes WHERE id = $1', [exit.id])).rows[0];
    assert.strictEqual(keeper, 'rm-second');
    assert.strictEqual(await beat(exit), 200);

    // Both at once: the second to get the lock is no owner any more, or is the last one.
    const both = await Promise.all([remove('rm-second'), remove('rm-owner', second)]);
    assert.strictEqual(both.filter((res) => res.status === 200).length, 1, JSON.stringify(both.map((r) => r.body)));
    const owners = await pool.query(
      "SELECT user_id FROM memberships WHERE organization_id = 'org-rm' AND role = 'owner'"
    );
    assert.strictEqual(owners.rowCount, 1);
    if (owners.rows[0].user_id !== 'rm-owner') {
      const back = await as(second, 'post', '/api/organizations/org-rm/members', {
        user_id: 'rm-owner',
        role: 'owner'
      });
      assert.strictEqual(back.status, 201, JSON.stringify(back.body));
      owner = await issueConsoleTestToken(
        { id: 'rm-owner', username: 'rm-owner', role: 'user', organization_id: 'org-rm', org_role: 'owner' },
        { expiresIn: '15m' }
      );
      assert.strictEqual((await remove('rm-second')).status, 200);
    }
  });

  it('tells apart what waits and what was blocked, and nothing of a hidden group', async () => {
    await person('rm-mixed', 'member');
    const waits = await device('rm-mixed');
    const blocked = await device('rm-mixed');
    const hidden = await device('rm-mixed');
    const hiddenExit = await device('rm-mixed', 'org-rm', 'EXIT_BRIDGE');
    await pool.query("UPDATE nodes SET is_quarantined = TRUE, quarantine_reason = 'Stolen' WHERE id = $1", [
      blocked.id
    ]);
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, subnet_cidr, is_hidden)
       VALUES ('cmp-rm-hidden', 'org-rm', 'Hidden', 'rm-hidden', '100.90.0.0/24', TRUE)`
    );
    await pool.query("UPDATE nodes SET compartment_id = 'cmp-rm-hidden' WHERE id = ANY($1::text[])", [
      [hidden.id, hiddenExit.id]
    ]);
    const res = await remove('rm-mixed');
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.deepStrictEqual([res.body.held, res.body.kept], [[waits.id], []]);
    assert.strictEqual(res.body.role, 'member');
    assert.ok(!('hidden' in res.body));
    assert.strictEqual(await beat(hidden), 403, 'it stops all the same');

    // The record of what happened is read by administrators and auditors too.
    await settleAuditWrites();
    const { rows } = await pool.query(
      "SELECT * FROM audit_events WHERE event_type = 'ORG_MEMBER_REMOVE' AND target_id = 'rm-mixed'"
    );
    assert.strictEqual(rows.length, 1);
    const entry = JSON.stringify(rows[0]);
    assert.ok(entry.includes(waits.id) && entry.includes('1 devices now wait'));
    for (const secret of [hidden, hiddenExit]) assert.ok(!entry.includes(secret.id));
  });

  it('does not remove the last owner, nor half of anything', async () => {
    const node = await device('rm-owner');
    assert.strictEqual((await remove('rm-owner')).status, 400);
    assert.strictEqual(await beat(node), 200);
    assert.strictEqual((await remove('rm-nobody')).status, 404);
  });
});
