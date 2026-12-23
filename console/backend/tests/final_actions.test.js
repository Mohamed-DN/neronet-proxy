const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const request = require('supertest');

const FLEET_TOKEN = crypto.randomBytes(24).toString('hex');
process.env.SOVEREIGN_REGISTRATION_TOKEN = FLEET_TOKEN;

const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { createApp } = require('../server');
const { nodeKey, register } = require('./helpers/nodeEnrolment');
const PreAuthKeyService = require('../services/PreAuthKeyService');

/** What an administrator removes, revokes or resets stays so: for the person, their sessions and their devices. */
describe('Final administrative actions', () => {
  let helper;
  let pool;
  let app;
  let root;

  const as = (token, method, path, body) =>
    request(app)[method](path).set('Authorization', `Bearer ${token}`).send(body);
  const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const tokenOf = (id, role, org, orgRole) =>
    issueConsoleTestToken({ id, username: id, role, organization_id: org, org_role: orgRole }, { expiresIn: '15m' });

  async function organisation(id) {
    await pool.query(
      "INSERT INTO organizations (id, name, slug, default_policy) VALUES ($1::text, $1::text, $1::text, 'open')",
      [id]
    );
  }

  async function join(id, org, role) {
    await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
      `mem-${id}-${org}`,
      id,
      org,
      role
    ]);
  }

  async function person(id, org, role = 'member', { platform = 'user', password } = {}) {
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id)
       VALUES ($1::text, $1::text, $1::text || '@example.test', $2, $3, $4)`,
      [id, password ? bcrypt.hashSync(password, 4) : 'x', platform, org]
    );
    await join(id, org, role);
    return tokenOf(id, platform, org, role);
  }

  const enrol = (key, extra = {}, options = { token: FLEET_TOKEN }) =>
    register(
      app,
      { public_key_hex: key, role: 'CLIENT_ORIGIN', endpoints: [], capability: { enabled: true }, ...extra },
      options
    );

  async function device(userId, org, role = 'CLIENT_ORIGIN') {
    const key = nodeKey();
    const res = await enrol(key);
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

  const beat = async (node, credential = node.credential) =>
    (await as(credential, 'post', '/v4/control/heartbeat', { node_id: node.id })).status;
  const netmapVersion = async () => Number((await one("SELECT epoch FROM mesh_epochs WHERE name = 'netmap'")).epoch);
  const isRevoked = async (key) =>
    Boolean(await one('SELECT 1 AS yes FROM revoked_keys WHERE public_key_hex = $1 AND expires_at > NOW()', [key]));

  before(async () => {
    helper = await setupTestDatabase();
    pool = helper.pool;
    app = createApp();
    root = await person('fa-root', 'org-default', 'owner', { platform: 'super-admin' });
    // The one of the test data would be another administrator.
    await pool.query("UPDATE users SET status = 'suspended' WHERE role = 'super-admin' AND id <> 'fa-root'");
  });

  after(async () => {
    if (helper) await helper.cleanup();
  });

  describe('deleting an account', () => {
    it('tells every device to drop the devices of that person', async () => {
      await organisation('fa-org-1');
      await person('fa-owner-1', 'fa-org-1', 'owner');
      const token = await person('fa-gone', 'fa-org-1');
      const laptop = await device('fa-gone', 'fa-org-1');
      const before = await netmapVersion();

      const res = await as(root, 'delete', '/api/users/fa-gone');
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.ok(await isRevoked(laptop.key), 'the key of the device is on the list the others obey');
      assert.ok((await netmapVersion()) > before, 'and they are told to look');
      assert.strictEqual(await beat(laptop), 401);
      assert.strictEqual((await as(token, 'get', '/api/nodes')).status, 401);
    });

    it('keeps the machines the network depends on', async () => {
      await organisation('fa-org-2');
      await person('fa-owner-2', 'fa-org-2', 'owner');
      await person('fa-builder', 'fa-org-2', 'admin');
      const exit = await device('fa-builder', 'fa-org-2', 'EXIT_BRIDGE');

      assert.strictEqual((await as(root, 'delete', '/api/users/fa-builder')).status, 200);
      assert.strictEqual((await one('SELECT user_id FROM nodes WHERE id = $1', [exit.id]))?.user_id, 'fa-owner-2');
      assert.ok(!(await isRevoked(exit.key)));
      assert.strictEqual(await beat(exit), 200);
    });

    it('is undone when it cannot be written in the audit trail', async () => {
      await person('fa-unrecorded', 'org-default');
      const node = await device('fa-unrecorded', 'org-default');
      await pool.query(
        "ALTER TABLE audit_events ADD CONSTRAINT refuse_deletes CHECK (event_type <> 'USER_DELETE') NOT VALID"
      );
      try {
        assert.strictEqual((await as(root, 'delete', '/api/users/fa-unrecorded')).status, 500);
      } finally {
        await pool.query('ALTER TABLE audit_events DROP CONSTRAINT refuse_deletes');
      }
      assert.ok(await one("SELECT 1 AS yes FROM users WHERE id = 'fa-unrecorded'"));
      assert.strictEqual(await isRevoked(node.key), false);

      assert.strictEqual((await as(root, 'delete', '/api/users/fa-unrecorded')).status, 200);
      // No waiting: the record is there as soon as the answer is.
      const kept = await one(
        "SELECT metadata_json FROM audit_events WHERE event_type = 'USER_DELETE' AND target_id = 'fa-unrecorded'"
      );
      assert.deepStrictEqual(kept.metadata_json.removed, [node.id]);
    });

    it('refuses the last administrator of the platform, and the last owner others still need', async () => {
      await pool.query("UPDATE users SET password_hash = $1 WHERE id = 'fa-root'", [
        bcrypt.hashSync('root-Password', 4)
      ]);
      const last = await as(root, 'delete', '/api/users/fa-root', { current_password: 'root-Password' });
      assert.strictEqual(last.status, 409);
      assert.strictEqual(last.body.code, 'last_administrator');

      await organisation('fa-org-3');
      await person('fa-owner-3', 'fa-org-3', 'owner');
      await person('fa-member-3', 'fa-org-3');
      const owner = await as(root, 'delete', '/api/users/fa-owner-3');
      assert.strictEqual(owner.status, 409);
      assert.strictEqual(owner.body.code, 'last_owner');
      assert.ok(await one("SELECT 1 AS yes FROM users WHERE id = 'fa-owner-3'"));
    });

    it('does not suspend the last administrator of the platform either', async () => {
      const res = await as(root, 'put', '/api/users/fa-root', { status: 'suspended' });
      assert.strictEqual(res.status, 409);
      assert.strictEqual((await one("SELECT status FROM users WHERE id = 'fa-root'")).status, 'active');
    });
  });

  describe('deleting an organisation', () => {
    it('leaves nobody and no device in the default one', async () => {
      await organisation('fa-org-4');
      const owner = await person('fa-owner-4', 'fa-org-4', 'owner', { password: 'root-Password' });
      const member = await person('fa-member-4', 'fa-org-4');
      await organisation('fa-org-5');
      await person('fa-both', 'fa-org-4');
      await join('fa-both', 'fa-org-5', 'auditor');
      const laptop = await device('fa-member-4', 'fa-org-4');

      const res = await as(owner, 'delete', '/api/organizations/fa-org-4', { current_password: 'root-Password' });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));

      assert.strictEqual((await one("SELECT status FROM users WHERE id = 'fa-member-4'")).status, 'suspended');
      assert.notStrictEqual((await as(member, 'get', '/api/nodes')).status, 200);
      assert.notStrictEqual((await as(owner, 'get', '/api/nodes')).status, 200);
      const both = await one("SELECT status, organization_id FROM users WHERE id = 'fa-both'");
      assert.deepStrictEqual(both, { status: 'active', organization_id: 'fa-org-5' });
      assert.ok(await isRevoked(laptop.key));
      assert.strictEqual(await beat(laptop), 401);
    });

    it('leaves an administrator of the platform at work', async () => {
      await pool.query("UPDATE users SET password_hash = $1 WHERE id = 'fa-root'", [
        bcrypt.hashSync('root-Password', 4)
      ]);
      await organisation('fa-org-6');
      await person('fa-root-6', 'fa-org-6', 'owner', { platform: 'super-admin' });
      assert.strictEqual(
        (await as(root, 'delete', '/api/organizations/fa-org-6', { current_password: 'root-Password' })).status,
        200
      );
      assert.strictEqual((await one("SELECT status FROM users WHERE id = 'fa-root-6'")).status, 'active');
    });
  });

  describe('changing a password', () => {
    it('ends the other sessions of the person and keeps the one that changed it', async () => {
      const here = await person('fa-pw', 'org-default', 'member', { password: 'old-Password-1' });
      const elsewhere = await tokenOf('fa-pw', 'user', 'org-default', 'member');
      const res = await as(here, 'put', '/api/users/fa-pw', {
        password: 'new-Password-1',
        current_password: 'old-Password-1'
      });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual((await as(elsewhere, 'get', '/api/users/fa-pw')).status, 401);
      assert.strictEqual((await as(here, 'get', '/api/users/fa-pw')).status, 200);
    });

    it('ends all of them when an administrator sets it', async () => {
      const token = await person('fa-reset', 'org-default', 'member', { password: 'old-Password-1' });
      await pool.query("UPDATE users SET password_hash = $1 WHERE id = 'fa-root'", [
        await bcrypt.hash('root-Password', 4)
      ]);
      const change = { password: 'new-Password-1', current_password: 'root-Password' };
      assert.strictEqual((await as(root, 'put', '/api/users/fa-reset', change)).status, 200);
      assert.strictEqual((await as(token, 'get', '/api/users/fa-reset')).status, 401);
    });

    it('does so for the hidden passwords too', async () => {
      const here = await person('fa-hidden', 'org-default', 'member', { password: 'old-Password-1' });
      const elsewhere = await tokenOf('fa-hidden', 'user', 'org-default', 'member');
      const res = await as(here, 'post', '/api/auth/setup-passwords', {
        current_password: 'old-Password-1',
        pwd_standard: 'new-Password-1'
      });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual((await as(elsewhere, 'get', '/api/users/fa-hidden')).status, 401);
      assert.strictEqual((await as(here, 'get', '/api/users/fa-hidden')).status, 200);
    });
  });

  describe('revoking a device', () => {
    it('does not let the caller choose a reason that means something to the console', async () => {
      const token = await person('fa-reason', 'org-default');
      for (const reason of ['app_suspended:x', 'quarantine: x', 'admission:x', 'r'.repeat(300), { a: 1 }]) {
        const node = await device('fa-reason', 'org-default');
        const res = await as(token, 'post', `/api/nodes/${node.id}/revoke`, { reason });
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        const again = await enrol(node.key);
        assert.strictEqual(again.status, 403, `reason ${JSON.stringify(reason)}: ${JSON.stringify(again.body)}`);
        assert.strictEqual(again.body.code, 'node_excluded', 'the node is told to leave the mesh at once');
      }
    });

    it('keeps the key out after the list the devices are sent has forgotten it', async () => {
      const node = await device('fa-root', 'org-default');
      const older = await PreAuthKeyService.createPreAuthKey({
        ownerId: 'fa-root',
        isReusable: true,
        preApproved: true
      });
      assert.strictEqual((await as(root, 'delete', `/api/nodes/${node.id}`)).status, 200);
      await pool.query("UPDATE revoked_keys SET expires_at = NOW() - INTERVAL '1 minute'");
      await require('../services/RevocationEngine').purgeExpired();

      assert.strictEqual((await enrol(node.key)).status, 403, 'not with the token of the fleet');
      assert.strictEqual(
        (await enrol(node.key, { preauth_key: older.secret }, {})).status,
        403,
        'not with a key made before'
      );

      const newer = await PreAuthKeyService.createPreAuthKey({ ownerId: 'fa-root', preApproved: true });
      const back = await enrol(node.key, { preauth_key: newer.secret }, {});
      assert.strictEqual(back.status, 200, `a key made since is a new decision: ${JSON.stringify(back.body)}`);
      assert.strictEqual((await enrol(node.key)).status, 200, 'and from then on it is an ordinary device');
    });
  });

  it('two owners who step down at the same moment do not leave the organisation without one', async () => {
    await organisation('fa-two');
    const first = await person('fa-two-a', 'fa-two', 'owner');
    const second = await person('fa-two-b', 'fa-two', 'owner');
    const down = (token, id) => as(token, 'put', `/api/organizations/fa-two/members/${id}`, { role: 'member' });
    await Promise.all([down(first, 'fa-two-b'), down(second, 'fa-two-a')]);
    const { n } = await one(
      "SELECT count(*)::int AS n FROM memberships WHERE organization_id = 'fa-two' AND role = 'owner'"
    );
    assert.strictEqual(n, 1);
  });

  it('an owner who is suspended does not count as the one who is left', async () => {
    await organisation('fa-paused');
    await person('fa-paused-a', 'fa-paused', 'owner');
    await person('fa-paused-b', 'fa-paused', 'owner');
    await pool.query("UPDATE users SET status = 'suspended' WHERE id = 'fa-paused-b'");
    const member = '/api/organizations/fa-paused/members/fa-paused-a';
    assert.notStrictEqual((await as(root, 'put', member, { role: 'member' })).status, 200);
    assert.notStrictEqual((await as(root, 'delete', member)).status, 200);
    assert.strictEqual((await as(root, 'delete', '/api/users/fa-paused-a')).body.code, 'last_owner');
    await pool.query("UPDATE users SET status = 'active' WHERE id = 'fa-paused-b'");
    assert.strictEqual((await as(root, 'put', member, { role: 'member' })).status, 200);
  });

  it('a registration token published in this repository enrols nobody in production', async () => {
    const config = require('../config/env');
    const published = 'sovereign_sec_token_replace_with_random_secret_' + 'hex_32';
    config.IS_PRODUCTION = true;
    process.env.SOVEREIGN_REGISTRATION_TOKEN = published;
    try {
      assert.strictEqual((await enrol(nodeKey(), {}, { token: published })).status, 401);
    } finally {
      config.IS_PRODUCTION = false;
      process.env.SOVEREIGN_REGISTRATION_TOKEN = FLEET_TOKEN;
    }
  });

  it('a device that registers again ends the credentials it had', async () => {
    const node = await device('fa-root', 'org-default');
    assert.strictEqual(await beat(node), 200);
    const again = await enrol(node.key, {}, {});
    assert.strictEqual(again.status, 200, JSON.stringify(again.body));
    assert.strictEqual(await beat(node), 401, 'whoever copied the old credential has nothing');
    assert.strictEqual(await beat(node, again.body.credential), 200);
  });
});
