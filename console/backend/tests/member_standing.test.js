const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const request = require('supertest');

const FLEET_TOKEN = crypto.randomBytes(24).toString('hex');
process.env.SOVEREIGN_REGISTRATION_TOKEN = FLEET_TOKEN;

const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { settleAuditWrites } = require('../utils/audit');
const { createApp } = require('../server');
const { nodeKey, register } = require('./helpers/nodeEnrolment');
const TotpService = require('../services/TotpService');
const { resetAuthenticator } = require('../scripts/reset-authenticator');

const PASSWORD = 'Standing-Pass-1!';

/** Somebody loses their phone, or has to be kept out for a while: every way back in is in the console. */
describe('Blocking a person and replacing a lost authenticator', () => {
  let helper;
  let pool;
  let app;

  const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const user = (id) => one('SELECT * FROM users WHERE id = $1', [id]);
  const as = (token, method, path, body) =>
    request(app)[method](path).set('Authorization', `Bearer ${token}`).send(body);
  const member = (id, what, token, body) => as(token, 'post', `/api/organizations/org-ms/members/${id}/${what}`, body);
  const signIn = (username) => request(app).post('/api/auth/login').send({ username, password: PASSWORD });
  const recorded = async (type, target) => {
    await settleAuditWrites();
    return one('SELECT * FROM audit_events WHERE event_type = $1 AND target_id = $2', [type, target]);
  };

  /** A person with an authenticator whose recovery codes are `<id>-1` and `<id>-2`. */
  async function person(id, role = 'member', { platform = 'user', secret = TotpService.generateSecret(20) } = {}) {
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id, totp_enabled, totp_secret,
                          totp_recovery_codes, authority_since)
       VALUES ($1::text, $1::text, $1::text || '@example.test', $2, $3, 'org-ms', $4, $5, $6::jsonb,
               NOW() - INTERVAL '9 days')`,
      [
        id,
        bcrypt.hashSync(PASSWORD, 4),
        platform,
        Boolean(secret),
        secret,
        JSON.stringify([1, 2].map((n) => TotpService.hashRecoveryCode(`${id}-${n}`)))
      ]
    );
    await pool.query(
      "INSERT INTO memberships (id, user_id, organization_id, role) VALUES ('mem-' || $1::text, $1::text, 'org-ms', $2)",
      [id, role]
    );
    const token = await issueConsoleTestToken(
      { id, username: id, role: platform, organization_id: 'org-ms', org_role: role },
      { expiresIn: '15m' }
    );
    return { token, secret };
  }

  async function device(userId, role = 'CLIENT_ORIGIN') {
    const body = { public_key_hex: nodeKey(), role: 'CLIENT_ORIGIN', endpoints: [], capability: { enabled: true } };
    const res = await register(app, body, { token: FLEET_TOKEN });
    const id = res.body.assigned_node_id;
    await pool.query("UPDATE nodes SET user_id = $2, organization_id = 'org-ms', role = $3 WHERE id = $1", [
      id,
      userId,
      role
    ]);
    return { id, credential: res.body.credential };
  }
  const beat = async (node) =>
    (await as(node.credential, 'post', '/v4/control/heartbeat', { node_id: node.id })).status;

  let owner;
  let admin;
  let platform;

  before(async () => {
    helper = await setupTestDatabase();
    pool = helper.pool;
    app = createApp();
    await pool.query(
      "INSERT INTO organizations (id, name, slug, default_policy) VALUES ('org-ms', 'org-ms', 'org-ms', 'open'), ('org-ms-2', 'org-ms-2', 'org-ms-2', 'open')"
    );
    owner = await person('ms-owner', 'owner');
    admin = await person('ms-admin', 'admin');
    platform = await person('ms-platform', 'owner', { platform: 'super-admin' });
  });

  after(async () => {
    if (helper) await helper.cleanup();
  });

  describe('one’s own', () => {
    it('is replaced with the password and an unused recovery code, and ends every other session', async () => {
      const lost = await person('ms-lost');
      const elsewhere = await issueConsoleTestToken(
        { id: 'ms-lost', username: 'ms-lost', role: 'user', organization_id: 'org-ms' },
        { expiresIn: '15m' }
      );
      const setup = (body) => as(lost.token, 'post', '/api/auth/mfa/setup', body);

      const noPassword = await setup({ recovery_code: 'ms-lost-1' });
      assert.deepStrictEqual([noPassword.status, noPassword.body.code], [400, 'own_password_needed']);
      const wrong = await setup({ current_password: PASSWORD, recovery_code: 'never' });
      assert.deepStrictEqual([wrong.status, wrong.body.code], [400, 'second_factor_invalid']);

      const started = await setup({ current_password: PASSWORD, recovery_code: 'ms-lost-1' });
      assert.strictEqual(started.status, 200, JSON.stringify(started.body));
      assert.strictEqual(
        (await user('ms-lost')).totp_secret,
        lost.secret,
        'the old one counts until the new one is shown'
      );
      const again = await setup({ current_password: PASSWORD, recovery_code: 'ms-lost-1' });
      assert.strictEqual(again.status, 400, 'a recovery code is good once');

      const typo = await as(lost.token, 'post', '/api/auth/mfa/verify', { code: '000000' });
      assert.deepStrictEqual([typo.status, typo.body.code], [400, 'second_factor_invalid']);
      const code = TotpService.generateTotp(started.body.secret);
      const done = await as(lost.token, 'post', '/api/auth/mfa/verify', { code });
      assert.strictEqual(done.status, 200, JSON.stringify(done.body));

      assert.strictEqual((await as(elsewhere, 'get', '/api/auth/me')).status, 401, 'the other session is over');
      assert.strictEqual((await as(done.body.token, 'get', '/api/auth/me')).status, 200);
      const step = (await signIn('ms-lost')).body.mfa_token;
      const old = await request(app).post('/api/auth/mfa/verify').send({ mfa_token: step, recovery_code: 'ms-lost-2' });
      assert.strictEqual(old.status, 401, 'the old recovery codes are gone');
      assert.ok(await recorded('AUTH_MFA_ENROLLED', 'ms-lost'));
    });

    it('is not replaced from the password step, whatever recovery code comes with it', async () => {
      await person('ms-step');
      const { mfa_token } = (await signIn('ms-step')).body;
      const res = await request(app)
        .post('/api/auth/mfa/setup')
        .send({ mfa_token, current_password: PASSWORD, recovery_code: 'ms-step-1' });
      assert.strictEqual(res.status, 409);
      assert.strictEqual(res.body.secret, undefined);
    });
  });

  describe('a member’s', () => {
    const proof = ({ secret }) => ({ current_password: PASSWORD, code: TotpService.generateTotp(secret) });
    const fresh = (id) => pool.query('UPDATE users SET totp_last_used_step = NULL WHERE id = $1', [id]);

    it('is taken away by an owner, and the password alone then opens only a new enrolment', async () => {
      const member1 = await person('ms-member');
      const res = await member('ms-member', 'reset-authenticator', owner.token, proof(owner));
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.deepStrictEqual(res.body, {}, 'no secret is shown');
      assert.strictEqual((await as(member1.token, 'get', '/api/auth/me')).status, 401);

      // MFA is not mandatory for a member here: without the mark the password would be enough.
      const step = (await signIn('ms-member')).body;
      assert.deepStrictEqual([step.mfa_required, step.mfa_setup_required, step.token], [true, true, undefined]);
      const setup = await request(app).post('/api/auth/mfa/setup').send({ mfa_token: step.mfa_token });
      const back = await request(app)
        .post('/api/auth/mfa/verify')
        .send({ mfa_token: step.mfa_token, code: TotpService.generateTotp(setup.body.secret) });
      assert.strictEqual(back.status, 200, JSON.stringify(back.body));
      assert.strictEqual(back.body.user.authenticator_reset_by, 'ms-owner', 'they read who did it');
      assert.ok(back.body.user.authenticator_reset_at);

      const row = await one(
        `SELECT authority_since > NOW() - INTERVAL '1 minute' AS young, password_set_by_other_at IS NULL AS own_password
           FROM users WHERE id = 'ms-member'`
      );
      assert.deepStrictEqual(row, { young: true, own_password: true }, 'the two do not count as two people');
      assert.strictEqual((await recorded('AUTH_MFA_RESET', 'ms-member')).actor_user_id, 'ms-owner');
    });

    it('needs the owner’s own password and second factor', async () => {
      await person('ms-kept');
      await fresh('ms-owner');
      const tries = [
        [{ code: proof(owner).code }, 'own_password_needed'],
        [{ ...proof(owner), current_password: 'wrong' }, 'own_password_wrong'],
        [{ current_password: PASSWORD }, 'second_factor_required'],
        [{ current_password: PASSWORD, code: '000000' }, 'second_factor_invalid']
      ];
      for (const [body, code] of tries) {
        const res = await member('ms-kept', 'reset-authenticator', owner.token, body);
        assert.deepStrictEqual([res.status, res.body.code], [400, code]);
      }
      await settleAuditWrites();
      const tried = await one(
        "SELECT count(*)::int AS n FROM audit_events WHERE event_type = 'AUTH_MFA_RESET_REJECTED' AND message LIKE '%second factor%'"
      );
      assert.strictEqual(tried.n, 1, 'a wrong code is written down');
      const bare = await person('ms-bare-owner', 'owner', { secret: null });
      const res = await member('ms-kept', 'reset-authenticator', bare.token, { current_password: PASSWORD });
      assert.deepStrictEqual([res.status, res.body.code], [403, 'own_authenticator_needed']);
      assert.strictEqual((await user('ms-kept')).totp_enabled, true);
    });

    it('is never one’s own, an owner’s, a platform administrator’s or that of somebody at work elsewhere', async () => {
      await person('ms-owner-2', 'owner');
      await person('ms-root', 'member', { platform: 'super-admin' });
      await person('ms-two-places');
      await pool.query(
        "INSERT INTO memberships (id, user_id, organization_id, role) VALUES ('mem-ms-two', 'ms-two-places', 'org-ms-2', 'member')"
      );
      const refused = async (id, by) => {
        await fresh('ms-owner');
        await fresh('ms-platform');
        const res = await member(id, 'reset-authenticator', by.token, proof(by));
        assert.strictEqual((await user(id)).totp_enabled, true, `${id} keeps it`);
        return res.body.code ?? res.status;
      };
      assert.strictEqual(await refused('ms-owner', owner), 'own_account');
      assert.strictEqual(await refused('ms-owner-2', owner), 'is_an_owner');
      assert.strictEqual(await refused('ms-owner-2', platform), 'is_an_owner');
      assert.strictEqual(await refused('ms-root', owner), 'platform_administrator');
      assert.strictEqual(await refused('ms-root', platform), 'platform_administrator');
      assert.strictEqual(await refused('ms-two-places', owner), 'belongs_elsewhere');
      assert.strictEqual(await refused('ms-kept', admin), 403);
    });

    it('is still an owner’s for a day after they stopped being one', async () => {
      const role = (id, to) => as(owner.token, 'put', `/api/organizations/org-ms/members/${id}`, { role: to });
      const refused = async (id) => {
        await fresh('ms-owner');
        const res = await member(id, 'reset-authenticator', owner.token, proof(owner));
        return res.body.code ?? res.status;
      };
      await person('ms-demoted', 'owner');
      assert.strictEqual((await role('ms-demoted', 'member')).status, 200);
      assert.strictEqual(await refused('ms-demoted'), 'is_an_owner');

      await person('ms-put-back', 'owner');
      await as(owner.token, 'delete', '/api/organizations/org-ms/members/ms-put-back');
      const back = await as(owner.token, 'post', '/api/organizations/org-ms/members', { user_id: 'ms-put-back' });
      assert.strictEqual(back.status, 201, JSON.stringify(back.body));
      assert.strictEqual(await refused('ms-put-back'), 'is_an_owner', 'nor by removing them and putting them back');

      await pool.query("UPDATE users SET owner_until = NOW() - INTERVAL '25 hours' WHERE id = 'ms-demoted'");
      assert.strictEqual(await refused('ms-demoted'), 200);
    });

    it('is taken away on the server for an owner', async () => {
      const { token } = await person('ms-owner-3', 'owner');
      assert.strictEqual(await resetAuthenticator('nobody'), false);
      assert.strictEqual(await resetAuthenticator('ms-owner-3'), true);
      assert.strictEqual((await as(token, 'get', '/api/auth/me')).status, 401);
      assert.strictEqual((await signIn('ms-owner-3')).body.mfa_setup_required, true);
      assert.strictEqual((await recorded('AUTH_MFA_RESET', 'ms-owner-3')).severity, 'critical');
    });
  });

  describe('Blocking', () => {
    it('ends the sessions and stops the devices at once, and lifting it brings back only the sign-in', async () => {
      const blocked = await person('ms-blocked', 'member', { secret: null });
      const laptop = await device('ms-blocked');
      const exit = await device('ms-blocked', 'EXIT_BRIDGE');
      assert.strictEqual(await beat(laptop), 200);

      const res = await member('ms-blocked', 'block', admin.token);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.deepStrictEqual(res.body, { held: [laptop.id], kept: [exit.id], ended_keys: [] });
      assert.strictEqual(await beat(laptop), 403);
      assert.strictEqual(await beat(exit), 200, 'the network does not stop with them');
      assert.strictEqual((await as(blocked.token, 'get', '/api/auth/me')).status, 401);
      assert.strictEqual((await signIn('ms-blocked')).status, 403);
      assert.ok(await recorded('ACCOUNT_BLOCK', 'ms-blocked'));
      const early = await as(admin.token, 'post', `/api/nodes/${laptop.id}/approve`);
      assert.deepStrictEqual([early.status, early.body.code], [409, 'person_blocked']);
      assert.strictEqual(await beat(laptop), 403, 'an approval is no way around the block');

      const list = (await as(owner.token, 'get', '/api/organizations/org-ms/members')).body.members;
      const row = list.find((m) => m.user_id === 'ms-blocked');
      assert.deepStrictEqual([row.status, row.blocked_here], ['suspended', true]);

      const lifted = await member('ms-blocked', 'unblock', admin.token);
      assert.strictEqual(lifted.status, 200, JSON.stringify(lifted.body));
      assert.deepStrictEqual(lifted.body, { waiting: 1, spaces: [] });
      assert.strictEqual((await signIn('ms-blocked')).status, 200);
      assert.strictEqual(await beat(laptop), 403, 'the device waits for an approval');
      assert.strictEqual((await as(admin.token, 'post', `/api/nodes/${laptop.id}/approve`)).status, 200);
      assert.strictEqual(await beat(laptop), 200);
      assert.strictEqual((await as(blocked.token, 'get', '/api/auth/me')).status, 401, 'the old session stays over');
    });

    it('stops what the person uses, whoever prepared it, and not what they prepared for somebody else', async () => {
      const uses = (node, id) =>
        pool.query("UPDATE nodes SET person_user_id = $2, person_source = 'assigned' WHERE id = $1", [node.id, id]);
      for (const [id, away] of [
        ['ms-uses', () => member('ms-uses', 'block', admin.token)],
        ['ms-used', () => as(owner.token, 'delete', '/api/organizations/org-ms/members/ms-used')]
      ]) {
        await person(id);
        const given = await device('ms-owner');
        await uses(given, id);
        const own = await device(id);
        await uses(own, id);
        const forOther = await device(id);
        await uses(forOther, 'ms-admin');

        const res = await away();
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        assert.deepStrictEqual([await beat(given), await beat(own), await beat(forOther)], [403, 403, 200]);
        const row = await one('SELECT user_id, person_user_id FROM nodes WHERE id = $1', [forOther.id]);
        assert.deepStrictEqual(row, { user_id: 'ms-owner', person_user_id: 'ms-admin' });
      }
      const lifted = await member('ms-uses', 'unblock', admin.token);
      assert.strictEqual(lifted.body.waiting, 2);
    });

    it('stops what somebody prepared for an account that is deleted, and keeps what it prepared for others', async () => {
      await person('ms-deleted');
      const given = await device('ms-owner');
      const forOther = await device('ms-deleted');
      await pool.query("UPDATE nodes SET person_user_id = 'ms-deleted' WHERE id = $1", [given.id]);
      await pool.query("UPDATE nodes SET person_user_id = 'ms-admin' WHERE id = $1", [forOther.id]);
      const res = await as(platform.token, 'delete', '/api/users/ms-deleted');
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.deepStrictEqual([await beat(given), await beat(forOther)], [403, 200]);
    });

    it('closes the spaces in the same step, so that a quick unblock does not leave them open', async () => {
      await person('ms-files');
      await pool.query(
        `INSERT INTO space_providers (id, organization_id, name, host, max_gib, token_hash)
         VALUES ('spp-ms', 'org-ms', 'Files', 'files.test', 100, repeat('a', 64))`
      );
      await pool.query(
        `INSERT INTO spaces (id, provider_id, user_id, name, size_gib, status, number)
         VALUES ('spc-ms', 'spp-ms', 'ms-files', 'photos', 5, 'open', 1), ('spc-ms-2', 'spp-ms', 'ms-files', 'music', 5, 'waiting', NULL)`
      );
      await member('ms-files', 'block', owner.token);
      const lifted = await member('ms-files', 'unblock', owner.token);
      assert.deepStrictEqual(lifted.body, { waiting: 0, spaces: ['photos'] });
      const { rows } = await pool.query("SELECT status FROM spaces WHERE provider_id = 'spp-ms' ORDER BY id");
      assert.deepStrictEqual(rows, [{ status: 'closing' }, { status: 'withdrawn' }]);
      assert.strictEqual((await one("SELECT kind FROM space_orders WHERE space_id = 'spc-ms'")).kind, 'close');
    });

    it('set by an owner is not lifted by an administrator, and lasts through a removal', async () => {
      await person('ms-firm');
      await member('ms-firm', 'block', owner.token);
      const no = async () => {
        const res = await member('ms-firm', 'unblock', admin.token);
        assert.deepStrictEqual([res.status, res.body.code], [403, 'blocked_by_owner']);
      };
      await no();
      const list = (await as(admin.token, 'get', '/api/organizations/org-ms/members')).body.members;
      assert.strictEqual(list.find((m) => m.user_id === 'ms-firm').blocked_by_owner, true);

      await as(admin.token, 'delete', '/api/organizations/org-ms/members/ms-firm');
      const { removed } = (await as(admin.token, 'get', '/api/organizations/org-ms/removed-members')).body;
      assert.ok(
        removed.some((m) => m.user_id === 'ms-firm'),
        'they are still found'
      );
      await as(admin.token, 'post', '/api/organizations/org-ms/members', { user_id: 'ms-firm' });
      assert.strictEqual((await user('ms-firm')).status, 'suspended');
      await no();
      assert.strictEqual((await member('ms-firm', 'unblock', owner.token)).status, 200);
    });

    it('keeps a removed person out of another organisation until the platform lifts it', async () => {
      await person('ms-moves');
      await member('ms-moves', 'block', owner.token);
      await as(owner.token, 'delete', '/api/organizations/org-ms/members/ms-moves');
      const add = () => as(platform.token, 'post', '/api/organizations/org-ms-2/members', { user_id: 'ms-moves' });
      const no = await add();
      assert.deepStrictEqual([no.status, no.body.code], [409, 'blocked_elsewhere']);
      await as(platform.token, 'put', '/api/users/ms-moves', { status: 'active' });
      assert.strictEqual((await add()).status, 201);
      assert.strictEqual((await user('ms-moves')).status, 'active');
    });

    it('answers an administrator with nothing of another organisation', async () => {
      await person('ms-left-over');
      const [here, there] = [await device('ms-left-over'), await device('ms-left-over')];
      await pool.query("UPDATE nodes SET organization_id = 'org-ms-2' WHERE id = $1", [there.id]);
      const res = await member('ms-left-over', 'block', owner.token);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.deepStrictEqual(res.body.held, [here.id]);
      assert.ok(!JSON.stringify(res.body).includes(there.id));
      assert.strictEqual(await beat(there), 403, 'it is stopped all the same');
    });

    it('is written down for each organisation without the devices of another', async () => {
      const two = await device('ms-two-places');
      const other = await device('ms-two-places');
      await pool.query("UPDATE nodes SET organization_id = 'org-ms-2' WHERE id = $1", [other.id]);
      const res = await member('ms-two-places', 'block', platform.token);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.deepStrictEqual(res.body.held.sort(), [two.id, other.id].sort());
      const { metadata_json: told } = await recorded('ACCOUNT_BLOCK', 'ms-two-places');
      assert.deepStrictEqual((typeof told === 'string' ? JSON.parse(told) : told).held, [two.id]);
      assert.strictEqual((await member('ms-two-places', 'unblock', platform.token)).status, 200);
    });

    it('is for whoever could remove the person', async () => {
      await person('ms-plain');
      const plain = await person('ms-plain-2');
      const code = async (id, token) => {
        const res = await member(id, 'block', token);
        return res.body.code ?? res.status;
      };
      assert.strictEqual(await code('ms-plain', plain.token), 403);
      assert.strictEqual(await code('ms-owner', admin.token), 'owner_only');
      assert.strictEqual(await code('ms-admin', admin.token), 'own_account');
      assert.strictEqual(await code('ms-root', owner.token), 'platform_administrator');
      assert.strictEqual(await code('ms-two-places', owner.token), 'belongs_elsewhere');
      assert.strictEqual(await code('ms-two-places', platform.token), 200);
      assert.strictEqual((await user('ms-owner')).status, 'active');
    });

    it('set by the platform is not lifted by an organisation, and through the API it stops the devices too', async () => {
      await person('ms-platform-block');
      const phone = await device('ms-platform-block');
      const res = await as(platform.token, 'put', '/api/users/ms-platform-block', { status: 'suspended' });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(await beat(phone), 403);
      const lifted = await member('ms-platform-block', 'unblock', owner.token);
      assert.deepStrictEqual([lifted.status, lifted.body.code], [403, 'blocked_by_platform']);
      assert.strictEqual((await recorded('ACCOUNT_BLOCK', 'ms-platform-block')).actor_user_id, 'ms-platform');
      assert.strictEqual((await member('ms-platform-block', 'unblock', platform.token)).status, 200);
      await as(platform.token, 'put', '/api/users/ms-platform-block', { status: 'suspended' });
      await as(platform.token, 'put', '/api/users/ms-platform-block', { status: 'active' });
      await settleAuditWrites();
      const { n } = await one(
        "SELECT count(*)::int AS n FROM audit_events WHERE event_type = 'ACCOUNT_UNBLOCK' AND target_id = 'ms-platform-block'"
      );
      assert.strictEqual(n, 2, 'opening it through the API is written down as well');
    });

    it('by the platform holds for somebody removed before it, also once they are put back', async () => {
      await person('ms-removed-first');
      await as(owner.token, 'delete', '/api/organizations/org-ms/members/ms-removed-first');
      await as(platform.token, 'put', '/api/users/ms-removed-first', { status: 'suspended' });
      await as(owner.token, 'post', '/api/organizations/org-ms/members', { user_id: 'ms-removed-first' });
      assert.strictEqual((await user('ms-removed-first')).status, 'suspended');
    });
  });

  it('lists who was removed until they are put back, and says so to whoever invites them again', async () => {
    await person('ms-gone');
    await as(owner.token, 'delete', '/api/organizations/org-ms/members/ms-gone');
    const removed = async () =>
      (await as(admin.token, 'get', '/api/organizations/org-ms/removed-members')).body.removed.filter(
        (m) => m.user_id === 'ms-gone'
      );
    assert.deepStrictEqual(await removed(), [
      { user_id: 'ms-gone', username: 'ms-gone', email: 'ms-gone@example.test' }
    ]);
    const invite = await as(owner.token, 'post', '/api/organizations/org-ms/invitations', {
      role: 'member',
      email: 'ms-gone@example.test'
    });
    assert.deepStrictEqual([invite.status, invite.body.error], [409, 'removed_here']);
    const back = await as(admin.token, 'post', '/api/organizations/org-ms/members', { user_id: 'ms-gone' });
    assert.strictEqual(back.status, 201, JSON.stringify(back.body));
    assert.deepStrictEqual(await removed(), []);
    assert.strictEqual((await user('ms-gone')).status, 'active');
  });

  it('makes an account one of the people of its organisation from the start', async () => {
    const make = (username, organization_id) =>
      as(platform.token, 'post', '/api/users', { username, password: PASSWORD, organization_id });
    const made = await make('ms-made', 'org-ms');
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    assert.deepStrictEqual(
      await one('SELECT organization_id, role FROM memberships WHERE user_id = $1', [made.body.user.id]),
      { organization_id: 'org-ms', role: 'member' }
    );
    assert.strictEqual((await user(made.body.user.id)).organization_id, 'org-ms');
    assert.strictEqual((await make('ms-nowhere', 'org-none')).status, 404);
    assert.strictEqual(await one("SELECT id FROM users WHERE username = 'ms-nowhere'"), undefined);
  });
});
