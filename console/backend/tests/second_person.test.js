const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { OWN_PASSWORD, OWN_PASSWORD_HASH } = require('./helpers/longStanding');
const { createApp } = require('../server');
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
      assert.equal((await as(own, 'put', '/api/users/sp-reset-own', change)).status, 200);
      const admin = await issueConsoleTestToken({ id: 'sp-reset-admin', username: 'sp-reset-admin', role: 'user' });
      const { id } = (await ask(root, 'sp-reset')).body.authorization;
      assert.equal((await approve(admin, id)).body.code, 'authority_too_recent');
      assert.equal((await approve(own, id)).status, 200, 'one who chose their own counts');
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
      await query("UPDATE organization_oidc_configs SET updated_at = NOW() WHERE id = 'sp-idp'");
      assert.equal((await approve(admin, id, {})).body.code, 'authority_too_recent');
      await query("UPDATE organization_oidc_configs SET updated_at = NOW() - INTERVAL '2 days' WHERE id = 'sp-idp'");
      assert.equal((await approve(admin, id, {})).status, 200);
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
