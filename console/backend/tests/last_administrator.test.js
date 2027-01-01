const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const request = require('supertest');

const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { createApp } = require('../server');
const { nodeKey } = require('./helpers/nodeEnrolment');
const NukeEngine = require('../modules/nuke/NukeEngine');
const Keys = require('../services/PreAuthKeyService');
const { CryptoShreddingService } = require('../services/CryptoShreddingService');

const { unlock } = require('../scripts/unlock-administrator');
const { countsFor, mark } = require('../services/PersonalSwitch');

const DURESS = 'Nuclear-Pass-1!';

/** Whatever way an account ends, somebody is left to run the platform and what was revoked stays revoked. */
describe('Accounts that end by their own hand', () => {
  let helper;
  let pool;
  let app;

  const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const exists = async (id) => Boolean(await one('SELECT 1 AS yes FROM users WHERE id = $1', [id]));
  const as = (token, method, path, body) =>
    request(app)[method](path).set('Authorization', `Bearer ${token}`).send(body);
  const destroyMyself = (token) =>
    as(token, 'post', '/api/nuke/user/self-destruct', {
      confirmation_text: 'DELETE MY ACCOUNT',
      disclaimer_accepted: true,
      current_password: 'Standard-Pass-1!'
    });
  const isRevoked = async (key) =>
    Boolean(await one('SELECT 1 AS yes FROM revoked_keys WHERE public_key_hex = $1', [key]));
  const bootstrapWorks = async (secret) => (await Keys.validateAndConsumePreAuthKey(secret, 'CLIENT_ORIGIN')).ok;

  async function organisation(id) {
    await pool.query(
      "INSERT INTO organizations (id, name, slug, default_policy) VALUES ($1::text, $1::text, $1::text, 'open')",
      [id]
    );
  }

  async function person(id, org, role = 'member', platform = 'user') {
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id)
       VALUES ($1::text, $1::text, $1::text || '@example.test', $2, $3, $4)`,
      [id, bcrypt.hashSync('Standard-Pass-1!', 4), platform, org]
    );
    await pool.query(
      `INSERT INTO memberships (id, user_id, organization_id, role) VALUES ('mem-' || $1::text, $1::text, $2, $3)`,
      [id, org, role]
    );
    return issueConsoleTestToken(
      { id, username: id, role: platform, organization_id: org, org_role: role },
      { expiresIn: '15m' }
    );
  }

  let address = 10;
  async function device(id, userId, org, role = 'CLIENT_ORIGIN') {
    address += 1;
    const key = nodeKey();
    await pool.query(
      `INSERT INTO nodes (id, user_id, organization_id, name, role, public_key, overlay_ipv4, overlay_ipv6)
       VALUES ($1, $2, $3, $1, $4, $5, $6, $7)`,
      [id, userId, org, role, key, `100.64.78.${address}`, `fd7a:115c:a1e0::78:${address}`]
    );
    return key;
  }

  before(async () => {
    helper = await setupTestDatabase();
    pool = helper.pool;
    app = createApp();
    await pool.query("UPDATE users SET status = 'suspended' WHERE role = 'super-admin'");
  });

  after(async () => {
    if (helper) await helper.cleanup();
  });

  it('the last administrator can neither destroy the account nor let a timer do it', async () => {
    const root = await person('la-root', 'org-default', 'owner', 'super-admin');
    const refused = await destroyMyself(root);
    assert.deepStrictEqual([refused.status, refused.body.code], [409, 'last_administrator']);
    assert.strictEqual((await as(root, 'get', '/api/nodes')).status, 200, 'and stays signed in');

    await pool.query(
      `INSERT INTO dead_man_switch (id, user_id, switch_tier, passphrase_hash, heartbeat_interval_seconds, status, next_deadline_at, last_heartbeat_at)
       VALUES ('dms-la-root', 'la-root', 'personal_user', 'x', 86400, 'active', NOW() - INTERVAL '1 hour', NOW() - INTERVAL '2 days')`
    );
    await NukeEngine.checkExpiredDeadManSwitches();
    assert.ok(await exists('la-root'));
    await pool.query("DELETE FROM dead_man_switch WHERE id = 'dms-la-root'");
  });

  it('whoever sets a timer that could not delete the account today is told so', async () => {
    const root = await issueConsoleTestToken({
      id: 'la-root',
      username: 'la-root',
      role: 'super-admin',
      organization_id: 'org-default'
    });
    await organisation('la-timed');
    const owner = await person('la-timed-owner', 'la-timed', 'owner');
    const member = await person('la-timed-member', 'la-timed');
    const inAnHour = new Date(Date.now() + 3600_000).toISOString();
    for (const [token, code] of [
      [root, 'last_administrator'],
      [owner, 'last_owner'],
      [member, undefined]
    ]) {
      const scheduled = await as(token, 'post', '/api/nuke/user/schedule', {
        scheduled_deletion_at: inAnHour,
        current_password: 'Standard-Pass-1!'
      });
      assert.deepStrictEqual([scheduled.status, scheduled.body.warning?.code], [200, code]);
      const armed = await as(token, 'post', '/api/nuke/personal-dms/setup', {
        current_password: 'Standard-Pass-1!',
        passphrase: 'a-phrase-to-check-in',
        heartbeat_interval_seconds: 3600
      });
      assert.deepStrictEqual([armed.status, armed.body.warning?.code], [200, code]);
    }
  });

  it('a duress password locks the last administrator, and destroys the account where there is another', async () => {
    const duress = bcrypt.hashSync(DURESS, 4);
    await pool.query("UPDATE users SET password_hash_nuclear_wipe = $1 WHERE id = 'la-root'", [duress]);
    const key = await device('la-laptop', 'la-root', 'org-default');
    const signIn = (username, password) => request(app).post('/api/auth/login').send({ username, password });

    const wrong = await signIn('la-root', 'Wrong-Pass-9!');
    const answer = await signIn('la-root', DURESS);
    assert.deepStrictEqual([answer.status, answer.body], [wrong.status, wrong.body], 'the answer of a wrong password');
    const left = await one("SELECT status, password_hash_nuclear_wipe FROM users WHERE id = 'la-root'");
    assert.deepStrictEqual(left, { status: 'revoked', password_hash_nuclear_wipe: null });
    assert.ok(await isRevoked(key));
    assert.strictEqual(await one("SELECT 1 AS yes FROM nodes WHERE id = 'la-laptop'"), undefined);
    assert.strictEqual((await signIn('la-root', 'Standard-Pass-1!')).status, 401);

    // Both timers of the test before were still running. Whoever is locked out cannot stop them.
    const timers = await one(
      `SELECT scheduled_deletion_at, (SELECT count(*)::int FROM dead_man_switch WHERE user_id = 'la-root') AS switches
         FROM users WHERE id = 'la-root'`
    );
    assert.deepStrictEqual(timers, { scheduled_deletion_at: null, switches: 0 });
    assert.strictEqual((await NukeEngine.getPersonalDMSStatus('la-root')).configured, false);
    // One that is there all the same, from before this rule, deletes nothing either.
    await pool.query("UPDATE users SET scheduled_deletion_at = NOW() - INTERVAL '1 hour' WHERE id = 'la-root'");
    await pool.query(
      `INSERT INTO dead_man_switch (id, user_id, switch_tier, passphrase_hash, heartbeat_interval_seconds, status, next_deadline_at, last_heartbeat_at)
       VALUES ('dms-la-locked', 'la-root', 'personal_user', 'x', 86400, 'active', NOW() - INTERVAL '1 hour', NOW() - INTERVAL '2 days')`
    );
    await NukeEngine.checkExpiredDeadManSwitches();
    assert.ok(await exists('la-root'), 'without it the server would make its first account again');
    await pool.query("UPDATE users SET scheduled_deletion_at = NULL WHERE id = 'la-root'");
    await pool.query("DELETE FROM dead_man_switch WHERE id = 'dms-la-locked'");

    assert.strictEqual(await unlock('la-nobody'), null);
    const marked = async () => {
      const { rows } = await pool.query("SELECT does_not_count, password_hash FROM users WHERE id = 'la-root'");
      return !countsFor(rows[0], 'password_hash');
    };
    await mark(pool, 'la-root', [['password_hash', false]]);
    assert.strictEqual(await marked(), true);
    const { password } = await unlock('la-root');
    assert.strictEqual(await marked(), false, 'the new password is their own');
    assert.strictEqual((await signIn('la-root', password)).status, 200, 'whoever runs the server opens it again');
    await pool.query("UPDATE users SET status = 'revoked' WHERE id = 'la-root'");

    await person('la-second', 'org-default', 'owner', 'super-admin');
    assert.deepStrictEqual(await unlock('la-root'), { others: ['la-second'] }, 'they can do it in the console');
    assert.strictEqual((await one("SELECT status FROM users WHERE id = 'la-root'")).status, 'revoked');
    await person('la-third', 'org-default', 'owner', 'super-admin');
    await pool.query("UPDATE users SET password_hash_nuclear_wipe = $1 WHERE id = 'la-third'", [duress]);
    assert.strictEqual((await signIn('la-third', DURESS)).status, 401);
    assert.strictEqual(await exists('la-third'), false);
  });

  it('the only owner stays while others need the organisation, and machines pass on', async () => {
    await organisation('la-org');
    const owner = await person('la-owner', 'la-org', 'owner');
    await person('la-member', 'la-org');
    const exit = await device('la-exit', 'la-owner', 'la-org', 'EXIT_BRIDGE');
    const phone = await device('la-phone', 'la-owner', 'la-org');

    const refused = await destroyMyself(owner);
    assert.deepStrictEqual([refused.status, refused.body.code], [409, 'last_owner']);
    assert.strictEqual(await isRevoked(phone), false, 'a refusal changes nothing');

    await pool.query("UPDATE memberships SET role = 'owner' WHERE user_id = 'la-member'");
    const done = await destroyMyself(owner);
    assert.strictEqual(done.status, 200, JSON.stringify(done.body));
    assert.strictEqual((await one("SELECT user_id FROM nodes WHERE id = 'la-exit'")).user_id, 'la-member');
    assert.strictEqual(await isRevoked(exit), false);
    assert.ok(await isRevoked(phone));
    assert.ok(
      await one('SELECT 1 AS yes FROM removed_node_keys WHERE public_key_hex = $1', [phone]),
      'the key is remembered as it was'
    );
  });

  it('whoever is alone in an organisation takes its machines along', async () => {
    await organisation('la-alone');
    const token = await person('la-hermit', 'la-alone', 'owner');
    const exit = await device('la-hermit-exit', 'la-hermit', 'la-alone', 'EXIT_BRIDGE');
    assert.strictEqual((await destroyMyself(token)).status, 200);
    assert.ok(await isRevoked(exit));
    assert.strictEqual(await one("SELECT 1 AS yes FROM nodes WHERE id = 'la-hermit-exit'"), undefined);
  });

  it('a revoked bootstrap key stays revoked when the account it was filed under goes', async () => {
    const secret = `bootstrap-${crypto.randomBytes(12).toString('hex')}`;
    const leaving = await person('la-fourth', 'org-default', 'owner', 'super-admin');
    await Keys.ensureBootstrapKey(secret, 'la-fourth');
    assert.ok(await bootstrapWorks(secret));
    await Keys.revokePreAuthKey('pak_bootstrap_admin', 'la-fourth', true);

    assert.strictEqual((await destroyMyself(leaving)).status, 200);
    assert.strictEqual(
      (await one("SELECT owner_id FROM preauth_keys WHERE id = 'pak_bootstrap_admin'")).owner_id,
      'la-second'
    );
    await Keys.ensureBootstrapKey(secret, 'la-second');
    assert.strictEqual(await bootstrapWorks(secret), false);
  });

  it('a bootstrap key in use goes on working for the next administrator', async () => {
    const secret = `bootstrap-${crypto.randomBytes(12).toString('hex')}`;
    const leaving = await person('la-fifth', 'org-default', 'owner', 'super-admin');
    await Keys.ensureBootstrapKey(secret, 'la-fifth');
    assert.strictEqual((await destroyMyself(leaving)).status, 200);
    assert.ok(await bootstrapWorks(secret));

    await pool.query("UPDATE preauth_keys SET owner_id = 'la-root' WHERE id = 'pak_bootstrap_admin'");
    await Keys.ensureBootstrapKey(secret, 'la-second');
    assert.strictEqual(
      (await one("SELECT owner_id FROM preauth_keys WHERE id = 'pak_bootstrap_admin'")).owner_id,
      'la-second',
      'a restart files it under an administrator at work: one of a locked account enrols nothing'
    );
  });

  it('people of a deleted organisation come back only into another one, and as they were', async () => {
    const root = await issueConsoleTestToken({
      id: 'la-second',
      username: 'la-second',
      role: 'super-admin',
      organization_id: 'org-default'
    });
    await organisation('la-closing');
    await organisation('la-next');
    await person('la-closing-owner', 'la-closing', 'owner');
    await person('la-worker', 'la-closing');
    await person('la-barred', 'la-closing');
    await pool.query("UPDATE users SET status = 'suspended' WHERE id = 'la-barred'");
    assert.strictEqual(
      (await as(root, 'delete', '/api/organizations/la-closing', { current_password: 'Standard-Pass-1!' })).status,
      200
    );

    assert.strictEqual((await as(root, 'put', '/api/users/la-barred', { status: 'suspended' })).status, 200);
    for (const id of ['la-worker', 'la-barred']) {
      const refused = await as(root, 'put', `/api/users/${id}`, { status: 'active' });
      assert.deepStrictEqual([refused.status, refused.body.code], [409, 'no_organisation'], id);
      const added = await as(root, 'post', '/api/organizations/la-next/members', { user_id: id, role: 'member' });
      assert.strictEqual(added.status, 201, JSON.stringify(added.body));
    }
    const statuses = await pool.query(
      "SELECT id, status FROM users WHERE id IN ('la-worker', 'la-barred') ORDER BY id"
    );
    assert.deepStrictEqual(statuses.rows, [
      { id: 'la-barred', status: 'suspended' },
      { id: 'la-worker', status: 'active' }
    ]);
    assert.strictEqual((await as(root, 'put', '/api/users/la-barred', { status: 'active' })).status, 200);
  });

  it('a wipe of the whole platform ends the bootstrap key for good', async () => {
    const secret = `bootstrap-${crypto.randomBytes(12).toString('hex')}`;
    await Keys.ensureBootstrapKey(secret, 'la-second');
    assert.ok(await bootstrapWorks(secret));
    await CryptoShreddingService.executeGlobalShred({ initiatorId: 'la-second', approverId: 'la-second' });
    await Keys.ensureBootstrapKey(secret, 'la-second');
    assert.strictEqual(await bootstrapWorks(secret), false);
  });

  it('whoever runs the server takes an account back from somebody else who chose its password', async () => {
    await pool.query("UPDATE users SET status = 'suspended' WHERE role = 'super-admin'");
    const session = await person('la-taken', 'org-default', 'admin', 'super-admin');
    const theirs = bcrypt.hashSync('Their-Pass-9!', 4);
    await pool.query(
      `UPDATE users SET password_hash = $1, password_hash_root = $1, password_hash_stealth_wipe = $1, password_hash_nuclear_wipe = $1,
              oidc_sub = 'somebody', oidc_idp_id = 'idp-la', oidc_linked_at = NOW(), oidc_role_before = 'member',
              scheduled_deletion_at = NOW() + INTERVAL '2 hours', kept_deletion_at = NOW() + INTERVAL '1 hour', deletion_writes = 1 WHERE id = 'la-taken'`,
      [theirs]
    );
    await pool.query(
      `INSERT INTO organization_oidc_configs (id, organization_id, issuer_url, client_id, client_secret, enabled)
       VALUES ('idp-la', 'org-default', 'https://idp.example.test', 'x', 'x', TRUE)`
    );
    await pool.query(
      `INSERT INTO passkeys (id, user_id, credential_id, public_key, uses, host, name, handle)
       VALUES (gen_random_uuid(), 'la-taken', 'cred-la', 'x', 0, 'example.test', 'theirs', 'h')`
    );
    await pool.query(
      `INSERT INTO dead_man_switch (id, user_id, switch_tier, passphrase_hash, heartbeat_interval_seconds, status, next_deadline_at, last_heartbeat_at)
       VALUES ('dms-la-taken', 'la-taken', 'personal_user', 'x', 864000, 'active', NOW() + INTERVAL '1 hour', NOW())`
    );
    await pool.query(
      `INSERT INTO connect_keys (id, organization_id, name, key_hash, can, created_by, expires_at)
       VALUES ('key-la', 'org-default', 'theirs', repeat('a', 64), '{devices}', 'la-taken', NOW() + INTERVAL '300 days')`
    );
    await device('la-theirs', 'la-taken', 'org-default');
    await pool.query(
      "INSERT INTO services (id, organization_id, node_id, name, port) VALUES ('svc-la', 'org-default', 'la-theirs', 'x', 80)"
    );
    await pool.query(
      `INSERT INTO service_links (id, organization_id, service_id, secret_sha256, created_by, ends_at)
       VALUES ('lnk-la', 'org-default', 'svc-la', repeat('b', 64), 'la-taken', NOW() + INTERVAL '3 days')`
    );
    await pool.query(
      `INSERT INTO alert_browsers (id, user_id, organization_id, way, endpoint_hash, subscription, label)
       VALUES ('chat-la', 'la-taken', 'org-default', 'telegram', 'la', 'x', 'x')`
    );
    await pool.query(
      `INSERT INTO bot_commands (user_id, organization_id, chat, may, expires_at)
       VALUES ('la-taken', 'org-default', 'chat-la', '{status}', NOW() + INTERVAL '90 days')`
    );
    await mark(pool, 'la-taken', [['password_hash', false]]);
    assert.strictEqual((await as(session, 'get', '/api/auth/me')).status, 200);

    await person('la-puppet', 'org-default', 'owner', 'super-admin');
    assert.deepStrictEqual(await unlock('la-taken'), { others: ['la-puppet'] });
    assert.strictEqual((await as(session, 'get', '/api/auth/me')).status, 200, 'a refusal changes nothing');

    const { password } = await unlock('la-taken', { anyway: true });
    const account = await one("SELECT * FROM users WHERE id = 'la-taken'");
    assert.deepStrictEqual(
      [
        account.password_hash_root,
        account.password_hash_stealth_wipe,
        account.password_hash_nuclear_wipe,
        account.oidc_sub
      ],
      [null, null, null, null]
    );
    assert.ok(account.password_set_by_other_at, 'the page asks for a password of their own');
    assert.strictEqual(countsFor(account, 'password_hash'), true);
    assert.strictEqual(await one("SELECT 1 AS yes FROM passkeys WHERE user_id = 'la-taken'"), undefined);
    assert.strictEqual((await as(session, 'get', '/api/auth/me')).status, 401, 'no session outlives it');
    const key = await one("SELECT ended_at FROM connect_keys WHERE id = 'key-la'");
    assert.ok(key.ended_at, 'nor a key for a program');
    const link = await one("SELECT ends_at <= NOW() AS over FROM service_links WHERE id = 'lnk-la'");
    assert.strictEqual(link.over, true, 'nor a link to a service');
    assert.strictEqual(await one("SELECT 1 AS yes FROM bot_commands WHERE user_id = 'la-taken'"), undefined);
    const soon = new Date(Date.now() + 6 * 86_400_000);
    const timers = await one("SELECT next_deadline_at FROM dead_man_switch WHERE id = 'dms-la-taken'");
    for (const day of [account.scheduled_deletion_at, account.kept_deletion_at, timers.next_deadline_at]) {
      assert.ok(day > soon, 'time to look at what they set');
    }
    const member = await one("SELECT role FROM memberships WHERE user_id = 'la-taken'");
    assert.strictEqual(
      member.role,
      'admin',
      'the shared sign-in gave an administrator of the platform nothing to take back'
    );
    const signIn = (secret) => request(app).post('/api/auth/login').send({ username: 'la-taken', password: secret });
    assert.strictEqual((await signIn('Their-Pass-9!')).status, 401);
    assert.strictEqual((await signIn(password)).status, 200);
    const event = await one(
      "SELECT event_type, actor_username FROM audit_events WHERE target_id = 'la-taken' AND severity = 'critical' ORDER BY created_at DESC LIMIT 1"
    );
    assert.deepStrictEqual(event, { event_type: 'USER_PASSWORD_CHANGE', actor_username: 'server operator' });
  });
});
