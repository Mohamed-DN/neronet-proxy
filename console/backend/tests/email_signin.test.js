// Sign-in with a username or an email, and invitations bound to an email.
//
// The email of an invitation is set only by the administrator who issues it. The account
// that accepts it carries that address, and nothing the accepting person sends can change
// it. Signing in by email must reveal nothing: an unknown address, an ambiguous one and a
// placeholder one all get the answer of an unknown username, through the same dummy
// bcrypt comparison.
const { describe, it, before, after, afterEach, mock } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const request = require('supertest');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { setupTestDatabase } = require('./helpers/db');
const { createApp } = require('../server');
const { settleAuditWrites } = require('../utils/audit');

const ORG = 'org-email-a';
const PASSWORD = 'Una frase lunga 7';
const OTHER_PASSWORD = 'Un altra frase 9';

describe('Sign-in by username or email, and email-bound invitations', () => {
  let dbHelper;
  let pool;
  let app;
  let ownerToken;
  let hash;
  let otherHash;
  const savedMfa = process.env.SOVEREIGN_MFA_MANDATORY;

  async function addAccount(id, { username = id, email, password = hash, status = 'active', orgRole = null } = {}) {
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, status, organization_id)
       VALUES ($1, $2, $3, $4, 'user', $5, $6)`,
      [id, username, email, password, status, ORG]
    );
    if (orgRole) {
      await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
        `mem-${id}`,
        id,
        ORG,
        orgRole
      ]);
    }
  }

  const login = (identifier, password = PASSWORD) =>
    request(app).post('/api/auth/login').send({ username: identifier, password });

  const invite = (body = {}) =>
    request(app).post(`/api/organizations/${ORG}/invitations`).set('Authorization', `Bearer ${ownerToken}`).send(body);

  const accept = (body) => request(app).post('/api/invitations/accept').send(body);

  let seq = 0;
  const freshName = () => `emailer${process.pid % 1000}x${++seq}`;

  before(async () => {
    dbHelper = await setupTestDatabase();
    pool = dbHelper.pool;
    app = createApp();
    hash = bcrypt.hashSync(PASSWORD, 4);
    otherHash = bcrypt.hashSync(OTHER_PASSWORD, 4);
    await pool.query(
      `INSERT INTO organizations (id, name, slug, default_policy) VALUES ($1, 'Casa Email', $1, 'deny')`,
      [ORG]
    );
    await addAccount('usr-em-owner', { email: 'owner@email.test', orgRole: 'owner' });
    ownerToken = await issueConsoleTestToken({
      sub: 'usr-em-owner',
      id: 'usr-em-owner',
      username: 'usr-em-owner',
      role: 'user',
      organization_id: ORG
    });
  });

  afterEach(() => {
    mock.restoreAll();
    if (savedMfa === undefined) delete process.env.SOVEREIGN_MFA_MANDATORY;
    else process.env.SOVEREIGN_MFA_MANDATORY = savedMfa;
  });

  after(async () => {
    if (dbHelper) await dbHelper.cleanup();
  });

  describe('an address belongs to one account, however it is written', () => {
    const MIGRATION = fs.readFileSync(path.join(__dirname, '../db/migrations/119_users_email_once.sql'), 'utf8');
    const hasIndex = async () =>
      (await pool.query("SELECT 1 FROM pg_indexes WHERE indexname = 'users_email_once'")).rowCount === 1;
    const tokenOf = (id, role = 'user') =>
      issueConsoleTestToken({ sub: id, id, username: id, role, organization_id: ORG });
    const change = async (id, body, as = id, role = 'user') =>
      request(app)
        .put(`/api/users/${id}`)
        .set('Authorization', `Bearer ${await tokenOf(as, role)}`)
        .send(body);
    const emailOf = async (id) => (await pool.query('SELECT email FROM users WHERE id = $1', [id])).rows[0].email;

    before(async () => {
      await addAccount('usr-em-one', { email: 'one@example.com' });
      await addAccount('usr-em-two', { email: 'two@example.com' });
      await pool.query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id)
         VALUES ('usr-em-super', 'usr-em-super', 'super@example.com', $1, 'super-admin', $2)`,
        [hash, ORG]
      );
    });

    it('refuses an address another account has, with and without the index', async () => {
      const taken = async () => {
        for (const email of ['one@example.com', 'ONE@Example.com', ' One@example.com ']) {
          const own = await change('usr-em-two', { email, current_password: PASSWORD });
          assert.deepStrictEqual([own.status, own.body.code], [409, 'email_taken'], email);
          const other = await change('usr-em-two', { email }, 'usr-em-super', 'super-admin');
          assert.deepStrictEqual([other.status, other.body.code], [409, 'email_taken'], email);
          const created = await request(app)
            .post('/api/users')
            .set('Authorization', `Bearer ${await tokenOf('usr-em-super', 'super-admin')}`)
            .send({ username: freshName(), password: PASSWORD, email });
          assert.deepStrictEqual([created.status, created.body.code], [409, 'email_taken'], email);
          const registered = await request(app)
            .post('/api/auth/register')
            .send({ username: freshName(), password: PASSWORD, email });
          assert.deepStrictEqual([registered.status, registered.body.code], [409, 'email_taken'], email);
        }
        assert.strictEqual(await emailOf('usr-em-two'), 'two@example.com');
        assert.strictEqual((await login('one@example.com')).status, 200);
      };
      assert.strictEqual(await hasIndex(), true);
      await taken();
      await pool.query('DROP INDEX IF EXISTS users_email_once');
      await taken();
      await pool.query(MIGRATION);
      assert.strictEqual(await hasIndex(), true);
    });

    it('refuses an address that is the username of another account', async () => {
      // Its owner had it as an address too, and has another one now. Sign-in takes a username first.
      await addAccount('usr-em-old', { username: 'old@example.com', email: 'new@example.com' });
      const res = await change('usr-em-two', { email: 'Old@example.com', current_password: PASSWORD });
      assert.deepStrictEqual([res.status, res.body.code], [409, 'email_taken']);
      const back = await change('usr-em-old', { email: 'old@example.com', current_password: PASSWORD });
      assert.strictEqual(back.status, 200, JSON.stringify(back.body));
    });

    it('gives an address to one of two who ask at once', async () => {
      await pool.query('DROP INDEX IF EXISTS users_email_once');
      const answers = await Promise.all([
        change('usr-em-one', { email: 'Both@example.com', current_password: PASSWORD }),
        change('usr-em-two', { email: 'both@example.com', current_password: PASSWORD }),
        request(app)
          .post('/api/auth/register')
          .send({ username: freshName(), password: PASSWORD, email: 'BOTH@example.com' })
      ]);
      await pool.query(MIGRATION);
      assert.strictEqual(answers.filter((r) => r.status === 409).length, 2, answers.map((r) => r.status).join());
      const { rows } = await pool.query("SELECT id FROM users WHERE lower(email) = 'both@example.com'");
      assert.strictEqual(rows.length, 1);
      await pool.query("DELETE FROM users WHERE lower(email) = 'both@example.com' AND id NOT LIKE 'usr-em-%'");
      for (const n of ['one', 'two']) {
        await pool.query('UPDATE users SET email = $2 WHERE id = $1', [`usr-em-${n}`, `${n}@example.com`]);
      }
    });

    it('refuses what is not an address', async () => {
      for (const email of ['two', 'a@b', 'two@@example.com', `${'a'.repeat(250)}@example.com`, 42, ['x@example.com']]) {
        const res = await change('usr-em-two', { email, current_password: PASSWORD });
        assert.deepStrictEqual([res.status, res.body.code], [400, 'invalid_email'], String(email).slice(0, 30));
      }
      const placeholder = await change('usr-em-two', { email: 'x@sovereign.local', current_password: PASSWORD });
      assert.strictEqual(placeholder.status, 400);
      assert.strictEqual(await emailOf('usr-em-two'), 'two@example.com');
    });

    it('asks for the own password before the own address changes, and not when it stays', async () => {
      const without = await change('usr-em-two', { email: 'new.two@example.com' });
      assert.deepStrictEqual([without.status, without.body.code], [400, 'own_password_needed']);
      const wrong = await change('usr-em-two', { email: 'new.two@example.com', current_password: 'not this one' });
      assert.deepStrictEqual([wrong.status, wrong.body.code], [400, 'own_password_wrong']);
      assert.strictEqual(await emailOf('usr-em-two'), 'two@example.com');

      assert.strictEqual((await change('usr-em-two', { email: 'two@example.com', bypass_apps: [] })).status, 200);
      const done = await change('usr-em-two', { email: ' New.Two@example.com ', current_password: PASSWORD });
      assert.strictEqual(done.status, 200, JSON.stringify(done.body));
      assert.strictEqual(done.body.user.email, 'New.Two@example.com');
      assert.strictEqual((await login('new.two@EXAMPLE.com')).status, 200);
    });

    it('older usernames that differ only in case keep the placeholder and sign in, and no new one is made', async () => {
      const name = freshName();
      const twin = name.toUpperCase();
      const made = await request(app).post('/api/auth/register').send({ username: name, password: PASSWORD });
      assert.strictEqual(made.status, 201, JSON.stringify(made.body));
      const again = await request(app).post('/api/auth/register').send({ username: twin, password: PASSWORD });
      assert.strictEqual(again.status, 409);
      await addAccount('usr-em-twin', { username: twin, email: `${twin}@sovereign.local` });
      for (const username of [name, twin]) {
        const res = await login(username);
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.body.user.username, username);
      }
    });

    it('the migration leaves accounts that already share an address alone', async () => {
      await pool.query('DROP INDEX IF EXISTS users_email_once');
      await addAccount('usr-em-s1', { email: 'Same@example.com' });
      await addAccount('usr-em-s2', { email: 'same@example.com' });
      await pool.query(MIGRATION);
      assert.strictEqual(await hasIndex(), false);
      assert.strictEqual(await emailOf('usr-em-s1'), 'Same@example.com');
      assert.strictEqual(await emailOf('usr-em-s2'), 'same@example.com');

      await pool.query("DELETE FROM users WHERE id IN ('usr-em-s1', 'usr-em-s2')");
      await pool.query(MIGRATION);
      assert.strictEqual(await hasIndex(), true);
    });
  });

  describe('migration', () => {
    it('invitations.email is nullable, lowercase, at most 255 characters and shaped like an address', async () => {
      const col = (
        await pool.query(
          `SELECT is_nullable FROM information_schema.columns WHERE table_name = 'invitations' AND column_name = 'email'`
        )
      ).rows[0];
      assert.ok(col, 'the email column exists');
      assert.strictEqual(col.is_nullable, 'YES');
      const insert = (email) =>
        pool.query(
          `INSERT INTO invitations (id, organization_id, token_hash, code_hash, email)
           VALUES ($1, $2, $3, $4, $5)`,
          [
            `inv-mig-${++seq}`,
            ORG,
            crypto.randomBytes(32).toString('hex'),
            crypto.randomBytes(32).toString('hex'),
            email
          ]
        );
      await insert(null);
      for (const bad of ['Upper@Example.com', 'no-at-sign', `${'a'.repeat(250)}@example.com`, '']) {
        await assert.rejects(() => insert(bad), /check|too long/i, `rejects ${bad.slice(0, 20)}`);
      }
    });
  });

  describe('a new username with "@"', () => {
    const PHRASE = 'Una frase lunga 7';
    const create = async (path, body) => {
      const req = request(app).post(path);
      if (path === '/api/users') {
        const admin = (await pool.query("SELECT id, username FROM users WHERE username = 'admin'")).rows[0];
        req.set('Authorization', `Bearer ${await issueConsoleTestToken({ ...admin, role: 'super-admin' })}`);
      }
      return req.send({ password: PHRASE, ...body });
    };
    let n = 0;

    for (const path of ['/api/auth/register', '/api/users']) {
      it(`${path} accepts it only as the account's own address`, async () => {
        const address = `own${++n}@example.com`;
        for (const body of [
          { username: 'someone@example.com' },
          { username: 'someone@example.com', email: `other${n}@example.com` }
        ]) {
          const res = await create(path, body);
          assert.strictEqual(res.status, 400, JSON.stringify(res.body));
          assert.strictEqual(res.body.code, 'invalid_username');
        }
        const own = await create(path, { username: address, email: address.toUpperCase() });
        assert.strictEqual(own.status, 201, JSON.stringify(own.body));
        assert.strictEqual((await login(address, PHRASE)).status, 200);
      });
    }
  });

  describe('sign-in', () => {
    it('an email works as the sign-in name, whatever its case', async () => {
      await addAccount('usr-em-ada', { username: 'ada', email: 'Ada.Lovelace@Example.com' });
      const byName = await login('ada');
      assert.strictEqual(byName.status, 200, JSON.stringify(byName.body));
      const byEmail = await login('ada.lovelace@EXAMPLE.com');
      assert.strictEqual(byEmail.status, 200, JSON.stringify(byEmail.body));
      assert.strictEqual(byEmail.body.user.id, 'usr-em-ada');
      assert.ok(byEmail.body.token);
      assert.strictEqual((await login('ada.lovelace@example.com', 'wrong password')).status, 401);
    });

    it('an exact username wins over an email equal to another account’s username', async () => {
      await addAccount('usr-em-x', { username: 'xavier', email: 'shared@example.com' });
      await addAccount('usr-em-y', { username: 'shared@example.com', email: 'y@example.com', password: otherHash });
      const asUsername = await login('shared@example.com', OTHER_PASSWORD);
      assert.strictEqual(asUsername.status, 200, JSON.stringify(asUsername.body));
      assert.strictEqual(asUsername.body.user.id, 'usr-em-y');
      // The owner of that address, trying it as an email, is not let in through the other account.
      assert.strictEqual((await login('shared@example.com', PASSWORD)).status, 401);
    });

    it('an unknown email gets the answer of an unknown username, through the dummy comparison', async () => {
      const compare = mock.method(bcrypt, 'compare');
      const unknownName = await login('nobody-here');
      const unknownEmail = await login('nobody@example.com');
      assert.strictEqual(unknownName.status, 401);
      assert.strictEqual(unknownEmail.status, 401);
      assert.deepStrictEqual(unknownEmail.body, unknownName.body);
      assert.strictEqual(compare.mock.callCount(), 8, 'four comparisons each, as for a real account');
      assert.strictEqual(new Set(compare.mock.calls.map((c) => c.arguments[1])).size, 1, 'against the dummy hash');
      assert.ok(compare.mock.calls[0].arguments[1].startsWith('$2a$10$'));
    });

    it('an email shared by several accounts, differing only in case, signs nobody in', async () => {
      // As in a database where they were there before the index.
      await pool.query('DROP INDEX IF EXISTS users_email_once');
      await addAccount('usr-em-d1', { username: 'dup-one', email: 'Twin@Example.com' });
      await addAccount('usr-em-d2', { username: 'dup-two', email: 'twin@example.com', password: otherHash });
      const compare = mock.method(bcrypt, 'compare');
      for (const [id, pw] of [
        ['twin@example.com', PASSWORD],
        ['TWIN@example.com', OTHER_PASSWORD]
      ]) {
        const res = await login(id, pw);
        assert.strictEqual(res.status, 401);
        assert.deepStrictEqual(res.body, { error: 'Invalid username or password' });
      }
      assert.strictEqual(new Set(compare.mock.calls.map((c) => c.arguments[1])).size, 1, 'only the dummy hash');
      assert.strictEqual((await login('dup-one')).status, 200, 'each still signs in by username');
    });

    it('the <username>@sovereign.local placeholder is not a sign-in name', async () => {
      await addAccount('usr-em-ph', { username: 'placeholder', email: 'placeholder@sovereign.local' });
      const res = await login('placeholder@sovereign.local');
      assert.strictEqual(res.status, 401);
      assert.deepStrictEqual(res.body, { error: 'Invalid username or password' });
      assert.strictEqual((await login('placeholder')).status, 200);
    });

    it('a suspended account is refused by email exactly as by username', async () => {
      await addAccount('usr-em-susp', { username: 'suspended-one', email: 'susp@example.com', status: 'suspended' });
      const byName = await login('suspended-one');
      const byEmail = await login('susp@example.com');
      assert.strictEqual(byName.status, 403);
      assert.strictEqual(byEmail.status, 403);
      assert.deepStrictEqual(byEmail.body, byName.body);
      assert.strictEqual((await login('susp@example.com', 'wrong password')).status, 401);
    });

    it('an administrator who signs in by email is still asked for an authenticator', async () => {
      process.env.SOVEREIGN_MFA_MANDATORY = 'admins';
      await addAccount('usr-em-adm', { username: 'mfa-admin', email: 'mfa.admin@example.com', orgRole: 'admin' });
      const res = await login('MFA.Admin@example.com');
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(res.body.mfa_required, true);
      assert.strictEqual(res.body.token, undefined);
    });
  });

  describe('invitation with an email', () => {
    it('stores the address normalised, shows it to the administrator, and never on the public accept', async () => {
      const created = await invite({ email: '  New.Person@Example.COM ' });
      assert.strictEqual(created.status, 201, JSON.stringify(created.body));
      assert.strictEqual(created.body.invitation.email, 'new.person@example.com');
      const listed = await request(app)
        .get(`/api/organizations/${ORG}/invitations`)
        .set('Authorization', `Bearer ${ownerToken}`);
      const mine = listed.body.invitations.find((i) => i.id === created.body.invitation.id);
      assert.strictEqual(mine.email, 'new.person@example.com');

      const username = freshName();
      const res = await accept({ token: created.body.token, username, password: PASSWORD });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      assert.ok(!JSON.stringify(res.body).includes('example.com'), 'the accept response carries no email');
      const user = (await pool.query('SELECT email FROM users WHERE username = $1', [username])).rows[0];
      assert.strictEqual(user.email, 'new.person@example.com');

      const byEmail = await login('NEW.PERSON@example.com');
      assert.strictEqual(byEmail.status, 200, JSON.stringify(byEmail.body));
      assert.strictEqual(byEmail.body.user.username, username);

      await settleAuditWrites();
      const audit = await pool.query(
        `SELECT * FROM audit_events WHERE target_id IN ($1) AND event_type LIKE 'INVITATION_%'`,
        [created.body.invitation.id]
      );
      assert.ok(audit.rows.length >= 2);
      assert.ok(!JSON.stringify(audit.rows).includes('new.person@example.com'), 'no email in the audit trail');
    });

    it('the accepting person cannot choose or change the address', async () => {
      const bound = await invite({ email: 'bound@example.com' });
      const u1 = freshName();
      const res = await accept({
        token: bound.body.token,
        username: u1,
        password: PASSWORD,
        email: 'attacker@example.com'
      });
      assert.strictEqual(res.status, 201);
      assert.strictEqual(
        (await pool.query('SELECT email FROM users WHERE username = $1', [u1])).rows[0].email,
        'bound@example.com'
      );

      const plain = await invite();
      assert.strictEqual(plain.body.invitation.email, null);
      const u2 = freshName();
      assert.strictEqual(
        (await accept({ token: plain.body.token, username: u2, password: PASSWORD, email: 'victim@example.com' }))
          .status,
        201
      );
      assert.strictEqual(
        (await pool.query('SELECT email FROM users WHERE username = $1', [u2])).rows[0].email,
        `${u2}@sovereign.local`,
        'without an address the placeholder applies, whatever the body says'
      );
    });

    it('an address that already belongs to an account is refused when the administrator creates it', async () => {
      await addAccount('usr-em-owned', { username: 'owned', email: 'Owned@Example.com' });
      const before = (await pool.query('SELECT count(*)::int AS n FROM invitations')).rows[0].n;
      const res = await invite({ email: 'owned@example.com' });
      assert.strictEqual(res.status, 409);
      assert.strictEqual(res.body.error, 'email_taken');
      assert.strictEqual((await pool.query('SELECT count(*)::int AS n FROM invitations')).rows[0].n, before);
    });

    it('refuses an address that is not one, is too long, or is a placeholder', async () => {
      for (const email of [
        'no-at-sign',
        'a@b',
        'two@@example.com',
        `${'a'.repeat(250)}@example.com`,
        42,
        'x@sovereign.local'
      ]) {
        const res = await invite({ email });
        assert.strictEqual(res.status, 400, String(email).slice(0, 30));
        assert.strictEqual(res.body.error, 'invalid_email');
      }
    });

    it('if the address was taken meanwhile, accepting fails safely and does not spend the invitation', async () => {
      const created = await invite({ email: 'late@example.com' });
      await addAccount('usr-em-late', { username: 'late-comer', email: 'LATE@example.com' });
      const res = await accept({ token: created.body.token, username: freshName(), password: PASSWORD });
      assert.ok(res.status >= 400 && res.status < 500, String(res.status));
      assert.ok(!JSON.stringify(res.body).toLowerCase().includes('late@example.com'));
      assert.notStrictEqual(res.body.error, 'username_taken');
      const stored = (await pool.query('SELECT used_at FROM invitations WHERE id = $1', [created.body.invitation.id]))
        .rows[0];
      assert.strictEqual(stored.used_at, null, 'the invitation is still usable');
    });
  });
});
