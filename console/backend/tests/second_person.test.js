const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { OWN_PASSWORD, OWN_PASSWORD_HASH } = require('./helpers/longStanding');
const { createApp } = require('../server');
const { unlock } = require('../scripts/unlock-administrator');
const TotpService = require('../services/TotpService');

/** What a session alone, or one person with two accounts, must not be able to do. */
describe('A session is not its owner, and one person is not two', () => {
  let db;
  let app;

  const query = (sql, params) => db.pool.query(sql, params);
  const as = (token, method, path, body) =>
    request(app)[method](path).set('Authorization', `Bearer ${token}`).send(body);
  const confirmed = (body = {}) => ({ ...body, current_password: OWN_PASSWORD });
  const events = async (actor) =>
    (await query('SELECT event_type FROM audit_events WHERE actor_user_id = $1', [actor])).rows.map(
      (r) => r.event_type
    );
  const exists = async (id) => (await query('SELECT 1 FROM users WHERE id = $1', [id])).rowCount === 1;

  async function organisation(id) {
    await query('INSERT INTO organizations (id, name, slug) VALUES ($1::text, $1::text, $1::text)', [id]);
  }

  /** since: how long ago the account, and its role, were made. */
  async function person(id, org, role, { platform = 'user', since = '2 days', hash = OWN_PASSWORD_HASH } = {}) {
    await query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id, authority_since)
       VALUES ($1::text, $1::text, $1::text || '@example.test', $2, $3, $4, NOW() - $5::interval)`,
      [id, hash, platform, org, since]
    );
    await query(
      `INSERT INTO memberships (id, user_id, organization_id, role, authority_since)
       VALUES ('mem-' || $1::text, $1::text, $2, $3, NOW() - $4::interval)`,
      [id, org, role, since]
    );
    return issueConsoleTestToken({ id, username: id, role: platform, organization_id: org, org_role: role });
  }

  const ask = (token, org, body = confirmed()) =>
    as(token, 'post', '/api/nuke/dual-auth/request', { target_type: 'organization', target_id: org, ...body });
  const approve = (token, id, body = confirmed()) => as(token, 'post', `/api/nuke/dual-auth/approve/${id}`, body);
  const destroyed = async (org) =>
    Boolean((await query('SELECT destroyed_at FROM organizations WHERE id = $1', [org])).rows[0].destroyed_at);

  before(async () => {
    db = await setupTestDatabase();
    app = createApp();
  });
  after(async () => {
    if (db) await db.cleanup();
  });

  describe('erasing an organisation', () => {
    it('asks both people for their own password', async () => {
      await organisation('sp-both');
      const owner = await person('sp-both-owner', 'sp-both', 'owner');
      const admin = await person('sp-both-admin', 'sp-both', 'admin');
      for (const current_password of [undefined, 'a guess']) {
        assert.equal((await ask(owner, 'sp-both', { current_password })).status, 400);
      }
      const asked = await ask(owner, 'sp-both');
      assert.equal(asked.status, 201, JSON.stringify(asked.body));
      const { id } = asked.body.authorization;
      for (const current_password of [undefined, 'a guess']) {
        assert.equal((await approve(admin, id, { current_password })).status, 400);
      }
      assert.equal(await destroyed('sp-both'), false);
      assert.ok((await events('sp-both-owner')).includes('NUKE_AUTHORIZATION_REJECTED'));
      assert.ok((await events('sp-both-admin')).includes('NUKE_AUTHORIZATION_REJECTED'));

      assert.equal((await approve(admin, id)).status, 200);
      assert.equal(await destroyed('sp-both'), true);
    });

    it('does not count an administrator made after the request or shortly before it, on either side', async () => {
      await organisation('sp-new');
      const owner = await person('sp-new-owner', 'sp-new', 'owner');
      const recent = await person('sp-new-recent', 'sp-new', 'owner', { since: '23 hours' });
      const refused = await ask(recent, 'sp-new');
      assert.equal(refused.status, 403);
      assert.equal(refused.body.code, 'authority_too_recent');

      const { id } = (await ask(owner, 'sp-new')).body.authorization;
      const later = await person('sp-new-later', 'sp-new', 'admin', { since: '0 days' });
      for (const token of [recent, later]) {
        const res = await approve(token, id);
        assert.equal(res.status, 403);
        assert.equal(res.body.code, 'authority_too_recent');
      }
      assert.equal(await destroyed('sp-new'), false);
    });

    it('does not count a member who is given the role, but does one who had it and is given another', async () => {
      await organisation('sp-raise');
      const owner = await person('sp-raise-owner', 'sp-raise', 'owner');
      const member = await person('sp-raise-member', 'sp-raise', 'member');
      const admin = await person('sp-raise-admin', 'sp-raise', 'admin');
      for (const id of ['sp-raise-member', 'sp-raise-admin']) {
        const path = `/api/organizations/sp-raise/members/${id}`;
        assert.equal((await as(owner, 'put', path, { role: 'owner' })).status, 200);
      }
      const { id } = (await ask(owner, 'sp-raise')).body.authorization;
      assert.equal((await approve(member, id)).body.code, 'authority_too_recent');
      assert.equal((await approve(admin, id)).status, 200);
    });

    it('does not count somebody whose password another person has just chosen', async () => {
      await organisation('sp-reset');
      const root = await person('sp-reset-root', 'sp-reset', 'owner', { platform: 'super-admin' });
      await person('sp-reset-admin', 'sp-reset', 'admin');
      const own = await person('sp-reset-own', 'sp-reset', 'admin');
      const change = confirmed({ password: OWN_PASSWORD });
      assert.equal((await as(root, 'put', '/api/users/sp-reset-admin', change)).status, 200);
      const mine = confirmed({ password: 'another-of-my-own' });
      assert.equal((await as(own, 'put', '/api/users/sp-reset-own', mine)).status, 200);
      const admin = await issueConsoleTestToken({ id: 'sp-reset-admin', username: 'sp-reset-admin', role: 'user' });
      const { id } = (await ask(root, 'sp-reset')).body.authorization;
      assert.equal((await approve(admin, id)).body.code, 'authority_too_recent');
      const approved = await approve(own, id, { current_password: 'another-of-my-own' });
      assert.equal(approved.status, 200, 'one who chose their own counts');
    });

    it('takes a fresh sign-in from people without a password here, unless the way they sign in has just changed', async () => {
      await organisation('sp-sso');
      await query(
        `INSERT INTO organization_oidc_configs (id, organization_id, issuer_url, client_id, client_secret, updated_at)
         VALUES ('sp-idp', 'sp-sso', 'https://id.example.test', 'c', 's', NOW() - INTERVAL '2 days')`
      );
      const sso = { hash: 'SSO_MANAGED_ACCOUNT' };
      const owner = await person('sp-sso-owner', 'sp-sso', 'owner', sso);
      const admin = await person('sp-sso-admin', 'sp-sso', 'admin', sso);
      await query("UPDATE users SET oidc_idp_id = 'sp-idp', oidc_sub = id WHERE organization_id = 'sp-sso'");
      const { id } = (await ask(owner, 'sp-sso', {})).body.authorization;

      const age = (minutes) =>
        query(
          `UPDATE console_sessions SET created_at = NOW() - $1 * INTERVAL '1 minute' WHERE user_id = 'sp-sso-admin'`,
          [minutes]
        );
      await age(6);
      const old = await approve(admin, id, {});
      assert.equal(old.status, 400);
      assert.equal(old.body.code, 'sign_in_again');
      await age(1);
      // Written into the table by hand, without a word about when.
      await query("UPDATE organization_oidc_configs SET issuer_url = 'https://mine.example.test' WHERE id = 'sp-idp'");
      assert.equal((await approve(admin, id, {})).body.code, 'authority_too_recent');
      await query("UPDATE organization_oidc_configs SET updated_at = NOW() - INTERVAL '2 days' WHERE id = 'sp-idp'");
      await query("UPDATE organization_oidc_configs SET client_secret = 'sealed-anew' WHERE id = 'sp-idp'");
      await query("UPDATE users SET oidc_idp_id = NULL WHERE id = 'sp-sso-admin'");
      assert.equal((await approve(admin, id, {})).body.code, 'authority_too_recent', 'nobody knows how they sign in');
      await query("UPDATE users SET oidc_idp_id = 'sp-idp' WHERE id = 'sp-sso-admin'");
      assert.equal((await approve(admin, id, {})).status, 200);
    });

    it('does not count an account that was opened again within the day, nor an administrator unlocked on the server', async () => {
      await organisation('sp-again');
      const owner = await person('sp-again-owner', 'sp-again', 'owner');
      await person('sp-again-admin', 'sp-again', 'admin');
      await query("UPDATE users SET status = 'suspended' WHERE id = 'sp-again-admin'");
      await query("UPDATE users SET status = 'active' WHERE id = 'sp-again-admin'");
      const admin = await issueConsoleTestToken({ id: 'sp-again-admin', username: 'sp-again-admin', role: 'user' });
      const { id } = (await ask(owner, 'sp-again')).body.authorization;
      assert.equal((await approve(admin, id)).body.code, 'authority_too_recent');

      await person('sp-locked', 'org-default', 'owner', { platform: 'super-admin' });
      const others = "role = 'super-admin' AND id <> 'sp-locked'";
      await query(`UPDATE users SET status = 'suspended' WHERE ${others}`);
      await query("UPDATE users SET status = 'revoked' WHERE id = 'sp-locked'");
      assert.ok(await unlock('sp-locked'));
      const { rows } = await query(
        "SELECT authority_since > NOW() - INTERVAL '1 minute' AS now FROM users WHERE id = 'sp-locked'"
      );
      assert.equal(rows[0].now, true);
      await query(`UPDATE users SET status = 'active' WHERE ${others}`);
    });
  });

  describe('closing an organisation', () => {
    it('asks its owner for their own password, and is refused under a legal hold', async () => {
      await organisation('sp-close');
      const owner = await person('sp-close-owner', 'sp-close', 'owner');
      const close = (body) => as(owner, 'delete', '/api/organizations/sp-close', body);
      const there = async () => (await query("SELECT 1 FROM organizations WHERE id = 'sp-close'")).rowCount === 1;
      for (const current_password of [undefined, 'a guess'])
        assert.equal((await close({ current_password })).status, 400);
      assert.ok((await events('sp-close-owner')).includes('ORG_DELETE_REJECTED'));

      await query(
        "INSERT INTO organization_legal_holds (id, organization_id, reason, imposed_by_user_id) VALUES ('sp-hold', 'sp-close', 'r', 'sp-close-owner')"
      );
      const held = await close(confirmed());
      assert.deepEqual([held.status, held.body.code], [409, 'legal_hold']);
      assert.ok(await there());
      await query("UPDATE organization_legal_holds SET active = FALSE WHERE id = 'sp-hold'");
      assert.equal((await close(confirmed())).status, 200);
      assert.equal(await there(), false);
    });
  });

  describe('deleting accounts', () => {
    const phrase = { confirmation_text: 'DELETE MY ACCOUNT', disclaimer_accepted: true };

    it('asks for the own password before somebody deletes their account', async () => {
      const token = await person('sp-leaver', 'org-default', 'member');
      for (const current_password of [undefined, 'a guess']) {
        const res = await as(token, 'post', '/api/nuke/user/self-destruct', { ...phrase, current_password });
        assert.equal(res.status, 400);
      }
      assert.ok(await exists('sp-leaver'));
      assert.ok((await events('sp-leaver')).includes('USER_SELF_DESTRUCT_REJECTED'));
      assert.equal((await as(token, 'post', '/api/nuke/user/self-destruct', confirmed(phrase))).status, 200);
      assert.equal(await exists('sp-leaver'), false);
    });

    it('asks for it before a timer or a switch that would delete the account, and not to stop one', async () => {
      const token = await person('sp-timer', 'org-default', 'member');
      const timer = { scheduled_deletion_at: new Date(Date.now() + 3_600_000).toISOString() };
      const dms = { passphrase: 'a-long-passphrase', heartbeat_interval_seconds: 3600 };
      for (const [path, body] of [
        ['/api/nuke/user/schedule', timer],
        ['/api/nuke/personal-dms/setup', dms]
      ]) {
        for (const current_password of [undefined, 'a guess']) {
          assert.equal((await as(token, 'post', path, { ...body, current_password })).status, 400);
        }
        assert.equal((await as(token, 'post', path, confirmed(body))).status, 200);
      }
      assert.equal((await as(token, 'post', '/api/nuke/user/cancel-scheduled')).status, 200);
      const unlocked = await as(token, 'post', '/api/nuke/personal-dms/unlock', { passphrase: dms.passphrase });
      assert.equal(unlocked.status, 200);
    });

    it('asks for it before an administrator goes, with the switch they had set, and not for anybody else', async () => {
      const root = await person('sp-root', 'org-default', 'owner', { platform: 'super-admin' });
      await person('sp-chief', 'org-default', 'owner', { platform: 'super-admin' });
      await person('sp-plain', 'org-default', 'member');
      await query(
        `INSERT INTO dead_man_switch (id, user_id, switch_tier, passphrase_hash, heartbeat_interval_seconds, next_deadline_at)
         VALUES ('dms-owner-master', 'sp-chief', 'owner_global', 'x', 86400, NOW() + INTERVAL '1 day')`
      );
      for (const current_password of [undefined, 'a guess']) {
        assert.equal((await as(root, 'delete', '/api/users/sp-chief', { current_password })).status, 400);
      }
      assert.ok(await exists('sp-chief'));
      assert.ok((await events('sp-root')).includes('USER_DELETE_REJECTED'));
      assert.equal((await as(root, 'delete', '/api/users/sp-plain')).status, 200);
      assert.equal((await as(root, 'delete', '/api/users/sp-chief', confirmed())).status, 200);
    });
  });

  it('asks for the own password before a session sets up a first authenticator', async () => {
    const token = await person('sp-first', 'org-default', 'member');
    for (const current_password of [undefined, 'a guess']) {
      const res = await as(token, 'post', '/api/auth/mfa/setup', { current_password });
      assert.equal(res.status, 400);
      assert.equal(res.body.secret, undefined);
    }
    assert.ok((await events('sp-first')).includes('AUTH_MFA_SETUP_REJECTED'));
    const { secret } = (await as(token, 'post', '/api/auth/mfa/setup', confirmed())).body;
    const done = await as(token, 'post', '/api/auth/mfa/verify', { code: TotpService.generateTotp(secret) });
    assert.equal(done.status, 200, JSON.stringify(done.body));
  });

  it('writes a wrong password for the hidden ones into the audit trail', async () => {
    const token = await person('sp-hidden', 'org-default', 'member');
    const body = { current_password: 'a guess', pwd_nuclear: 'planted-by-a-thief' };
    assert.equal((await as(token, 'post', '/api/auth/setup-passwords', body)).status, 400);
    assert.ok((await events('sp-hidden')).includes('AUTH_STEGANO_UPDATE_REJECTED'));
  });

  it('answers an unknown role of an organisation with 400', async () => {
    await organisation('sp-roles');
    const owner = await person('sp-roles-owner', 'sp-roles', 'owner');
    const members = '/api/organizations/sp-roles/members';
    for (const role of ['emperor', { a: 1 }]) {
      const added = await as(owner, 'post', members, { user_id: 'sp-roles-owner', role });
      const changed = await as(owner, 'put', `${members}/sp-roles-owner`, { role });
      assert.deepEqual([added.status, added.body.code], [400, 'unknown_role']);
      assert.deepEqual([changed.status, changed.body.code], [400, 'unknown_role']);
    }
  });
});
