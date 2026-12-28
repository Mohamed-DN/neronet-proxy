// The shared sign-in of the Nero products (ADR 0069), against a provider that answers as the real one was measured to.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { startIdentityProvider } = require('./helpers/identityProvider');
const { refreshCookie } = require('./helpers/refreshCookie');
const { OWN_PASSWORD, OWN_PASSWORD_HASH } = require('./helpers/longStanding');
const AlertService = require('../services/AlertService');
const { settleAuditWrites } = require('../utils/audit');
const { createApp } = require('../server');

const RETURN = 'http://localhost:8081/oidc/callback';
const ADMIN = 'nero_neronet_admin';
const MEMBER = 'nero_neronet_member';
const BASE = '/api/shared-sign-in';

describe('the shared sign-in', () => {
  let db;
  let app;
  let idp;
  let boss; // an administrator of the platform, signed in here
  let ProviderSessions;
  const query = (...args) => db.pool.query(...args);

  before(async () => {
    db = await setupTestDatabase();
    app = createApp();
    idp = await startIdentityProvider();
    ProviderSessions = require('../services/ProviderSessions');
    await account('boss', { role: 'super-admin' });
    boss = await localSignIn('boss');
  });
  after(async () => {
    await idp.close();
    await db.cleanup();
  });
  beforeEach(() => {
    Object.assign(idp, {
      down: false,
      slowMs: 0,
      tamperRenewal: null,
      clientSecret: 'test-client-secret-not-a-real-one'
    });
  });

  async function account(name, { role = 'user', orgRole = null } = {}) {
    await query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id)
       VALUES ($1::text, $1::text, $1::text || '@home.test', $2, $3, 'org-default')`,
      [name, OWN_PASSWORD_HASH, role]
    );
    if (orgRole) {
      await query(`INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, 'org-default', $3)`, [
        `mem-${name}`,
        name,
        orgRole
      ]);
    }
  }

  const call = (method, path, token, body) => {
    const req = request(app)[method](path);
    if (token) req.set('Authorization', `Bearer ${token}`);
    return req.send(body);
  };
  const local = (username) => call('post', '/api/auth/login', null, { username, password: OWN_PASSWORD });
  async function localSignIn(username) {
    const res = await local(username);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res;
  }
  const refresh = (session) => call('post', '/api/auth/refresh', null, { refreshToken: refreshCookie(session) });
  const cookieOf = (res) => res.headers['set-cookie'].find((c) => c.startsWith('neronet_oidc=')).split(';')[0];

  async function setUp(extra = {}) {
    const shown = await call('post', `${BASE}/connection/look`, boss.body.token, { issuer_url: idp.issuer });
    assert.equal(shown.status, 200, JSON.stringify(shown.body));
    return call('put', `${BASE}/connection`, boss.body.token, {
      issuer_url: idp.issuer,
      client_id: idp.clientId,
      client_secret: idp.clientSecret,
      redirect_uri: RETURN,
      keys: shown.body.keys.map((k) => k.thumbprint),
      current_password: OWN_PASSWORD,
      ...extra
    });
  }
  const setting = (change) =>
    call('patch', `${BASE}/connection`, boss.body.token, { ...change, current_password: OWN_PASSWORD });

  const start = (body = {}) => call('post', `${BASE}/start`, null, body);
  const finish = (begun, back) =>
    request(app)
      .post('/api/auth/oidc/callback')
      .set('Cookie', cookieOf(begun))
      .send({ organization_id: 'org-default', ...back });
  async function signIn(sub, options, said = { is_new: true }) {
    const begun = await start(said);
    assert.equal(begun.status, 200, JSON.stringify(begun.body));
    return finish(begun, idp.authorize(begun.body.authUrl, sub, options));
  }
  /** Somebody new, known to the provider with these groups. */
  function person(groups, email) {
    const sub = crypto.randomUUID();
    idp.people.set(sub, { groups, email: email || `${sub.slice(0, 8)}@people.test`, blocked: false });
    return sub;
  }
  const roleOf = async (sub) =>
    (
      await query(
        `SELECT m.role, u.status FROM users u LEFT JOIN memberships m ON m.user_id = u.id AND m.organization_id = 'org-default'
          WHERE u.oidc_sub = $1`,
        [sub]
      )
    ).rows[0];
  const count = async (table) => (await query(`SELECT COUNT(*)::int AS n FROM ${table}`)).rows[0].n;

  async function connect(token, sub, options = {}) {
    const begun = await call('post', `${BASE}/account/connect`, token, { current_password: OWN_PASSWORD });
    if (begun.status !== 200) return begun;
    return request(app)
      .post(`${BASE}/account/connect/finish`)
      .set('Authorization', `Bearer ${options.token || token}`)
      .set('Cookie', cookieOf(begun))
      .send(idp.authorize(begun.body.authUrl, sub, options));
  }

  describe('setting it up', () => {
    it('is off, and then nothing of it answers', async () => {
      assert.deepEqual((await call('get', BASE)).body, { enabled: false });
      assert.equal((await start()).body.code, 'not_enabled');
      assert.deepEqual((await call('get', `${BASE}/connection`, boss.body.token)).body, { configured: false });
    });

    it('is for administrators of the platform, with their password', async () => {
      await account('org-owner', { orgRole: 'owner' });
      const owner = await localSignIn('org-owner');
      for (const [method, path] of [
        ['get', '/connection'],
        ['post', '/connection/look'],
        ['put', '/connection'],
        ['patch', '/connection'],
        ['post', '/connection/keys'],
        ['delete', '/connection'],
        ['post', '/people/boss/disconnect']
      ]) {
        const body = { current_password: OWN_PASSWORD };
        assert.equal((await call(method, BASE + path, owner.body.token, body)).status, 403, path);
        assert.equal((await call(method, BASE + path, null, body)).status, 401, path);
      }
      assert.equal((await setUp({ current_password: 'wrong' })).body.code, 'own_password_wrong');
      assert.equal((await setUp({ current_password: undefined })).body.code, 'own_password_needed');
    });

    it('stores only the keys that were shown, and only a proper address', async () => {
      assert.equal((await setUp({ keys: [] })).body.code, 'keys_changed');
      assert.equal((await setUp({ keys: ['something-else'] })).body.code, 'keys_changed');
      for (const redirect_uri of ['https://elsewhere.test/oidc/callback', `${RETURN}?x=1`, 'http://localhost:8081/']) {
        assert.equal((await setUp({ redirect_uri })).body.code, 'bad_return_address', redirect_uri);
      }
      const look = (issuer_url) => call('post', `${BASE}/connection/look`, boss.body.token, { issuer_url });
      assert.equal((await look('http://iam.example.com/x')).body.code, 'bad_address');
      idp.discovery = { token_endpoint: 'https://elsewhere.test/token' };
      assert.equal((await look(idp.issuer)).body.code, 'bad_address');
      idp.discovery = {};
      assert.equal(await count('organization_oidc_configs'), 0);
    });

    it('is on after that, and never shows the secret', async () => {
      const res = await setUp();
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.enabled, true);
      assert.deepEqual(res.body.groups, { [idp.group(ADMIN)]: 'admin', [idp.group(MEMBER)]: 'member' });
      assert.ok(!JSON.stringify(res.body).includes(idp.clientSecret));
      const { rows } = await query('SELECT client_secret, signing_keys FROM organization_oidc_configs');
      assert.ok(!rows[0].client_secret.includes(idp.clientSecret));
      assert.equal(rows[0].signing_keys.length, 1);
      assert.deepEqual((await call('get', BASE)).body, {
        enabled: true,
        host: new URL(idp.issuer).host
      });
    });
  });

  describe('coming in', () => {
    it('gives a new account the role its groups name, the highest', async () => {
      const sub = person([MEMBER, ADMIN, 'nero_nerofs_viewer', 'nero_owners']);
      const res = await signIn(sub);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.user.role, 'user');
      assert.equal((await roleOf(sub)).role, 'admin');
    });

    it('needs a group of ours, with the domain', async () => {
      const users = await count('users');
      for (const groups of [[], ['nero_owners'], ['nero_nerofs_viewer'], [`${ADMIN}@elsewhere.test`], [`x${MEMBER}`]]) {
        const res = await signIn(person(groups));
        assert.deepEqual([res.status, res.body.code], [401, 'no_access'], groups.join());
      }
      assert.equal(await count('users'), users);
    });

    it('refuses every token that is not exactly right', async () => {
      const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
      const now = Math.floor(Date.now() / 1000);
      const wrong = {
        issuer: { claims: { iss: 'https://elsewhere.test' } },
        audience: { claims: { aud: 'nerofs' } },
        nonce: { claims: { nonce: 'another' } },
        'no nonce': { omit: ['nonce'] },
        expired: { claims: { exp: now - 120 } },
        'without an end': { omit: ['exp'] },
        'from the future': { claims: { iat: now + 600 } },
        'no subject': { omit: ['sub'] },
        none: { algorithm: 'none' },
        HS256: { algorithm: 'HS256', key: idp.clientSecret },
        RS256: { algorithm: 'RS256', key: rsa },
        'groups in a sentence': { claims: { groups: idp.group(ADMIN) + ' and more' } },
        'no token': { noIdToken: true }
      };
      for (const [what, tamper] of Object.entries(wrong)) {
        const res = await signIn(person([ADMIN]), { tamper });
        assert.equal(res.status, 401, `${what}: ${JSON.stringify(res.body)}`);
        assert.equal(res.body.token, undefined);
      }
      assert.equal((await call('get', `${BASE}/connection`, boss.body.token)).body.trouble, null);
    });

    it('refuses another state, a code of somebody else, and either one twice', async () => {
      const sub = person([MEMBER]);
      const [mine, theirs] = [await start({ is_new: true }), await start({ is_new: true })];
      const [me, them] = [idp.authorize(mine.body.authUrl, sub), idp.authorize(theirs.body.authUrl, sub)];
      assert.equal((await finish(mine, { ...me, state: them.state })).status, 401);
      assert.equal((await finish(mine, them)).status, 401);
      assert.equal((await finish(mine, { code: them.code, state: me.state })).status, 401, 'made for another verifier');
      assert.equal((await finish(mine, me)).status, 200);
      assert.equal((await finish(mine, me)).status, 401);
    });

    it('does not take an account over by its address, and says how to connect it', async () => {
      await account('gina', { orgRole: 'member' });
      const res = await signIn(person([ADMIN], 'gina@home.test'));
      assert.deepEqual([res.status, res.body.code], [401, 'address_taken']);
      assert.equal((await query("SELECT oidc_sub FROM users WHERE id = 'gina'")).rows[0].oidc_sub, null);
    });

    it('counts as a check-in of the switch of whoever signs in with it', async () => {
      const sub = person([ADMIN]);
      await signIn(sub);
      await query(
        `INSERT INTO dead_man_switch (id, user_id, switch_tier, passphrase_hash, heartbeat_interval_seconds,
                                      last_heartbeat_at, next_deadline_at)
         SELECT 'dms-sso', id, 'personal_user', '', 864000, NOW() - INTERVAL '5 days', NOW() + INTERVAL '5 days'
           FROM users WHERE oidc_sub = $1`,
        [sub]
      );
      await signIn(sub);
      const { rows } = await query(
        "SELECT next_deadline_at > NOW() + INTERVAL '9 days' AS again FROM dead_man_switch WHERE id = 'dms-sso'"
      );
      assert.equal(rows[0].again, true);
    });

    it('stays tied to the provider through the second step', async () => {
      const TotpService = require('../services/TotpService');
      const { CryptoShreddingService } = require('../services/CryptoShreddingService');
      const sub = person([ADMIN]);
      await signIn(sub);
      const secret = TotpService.generateSecret(20);
      await query('UPDATE users SET totp_enabled = TRUE, totp_secret = $1 WHERE oidc_sub = $2', [
        await CryptoShreddingService.sealForOrg('org-default', secret),
        sub
      ]);
      const first = await signIn(sub);
      assert.equal(first.body.mfa_required, true, JSON.stringify(first.body));
      const session = await call('post', '/api/auth/mfa/verify', null, {
        mfa_token: first.body.mfa_token,
        code: TotpService.generateTotp(secret)
      });
      assert.equal(session.status, 200, JSON.stringify(session.body));
      idp.people.get(sub).blocked = true;
      assert.equal((await refresh(session)).body.code, 'provider_session_over');
    });

    it('lasts a day at most, and asks again who it is when that is wanted', async () => {
      await signIn(person([MEMBER]));
      const { rows } = await query(
        `SELECT s.expires_at <= p.started_at + INTERVAL '24 hours' AS in_a_day FROM console_sessions s
           JOIN provider_sign_ins p ON p.id = s.provider_sign_in_id`
      );
      assert.ok(rows.length > 0 && rows.every((r) => r.in_a_day));
      const prompt = async (body) => new URL((await start(body)).body.authUrl).searchParams.get('prompt');
      assert.deepEqual([await prompt({}), await prompt({ fresh: true })], [null, 'login']);
    });

    it('counts as fresh only if the provider says when it last asked', async () => {
      const sub = person([ADMIN]);
      const hour = 3600;
      const now = Math.floor(Date.now() / 1000);
      const made = (await signIn(sub)).body.user.id;
      await query(`UPDATE users SET role = 'super-admin' WHERE id = $1`, [made]);
      const removal = async (options) => {
        const name = `leaving-${crypto.randomUUID().slice(0, 8)}`;
        await account(name, { role: 'super-admin' });
        const session = await signIn(sub, options);
        const res = await call('delete', `/api/users/${name}`, session.body.token);
        await query(`UPDATE users SET role = 'user' WHERE id = $1`, [name]);
        return [res.status, res.body.code];
      };
      assert.deepEqual(await removal({ authTime: now - 2 * hour }), [400, 'sign_in_again']);
      assert.deepEqual(await removal({ tamper: { omit: ['auth_time'] } }), [400, 'sign_in_again'], 'not said');
      assert.deepEqual(await removal({ tamper: { claims: { auth_time: String(now) } } }), [400, 'sign_in_again']);
      assert.equal((await removal({ authTime: now }))[0], 200);
      const { rows } = await query(
        `SELECT COUNT(*) FILTER (WHERE authenticated_at IS NULL)::int AS unsaid,
                COUNT(*) FILTER (WHERE authenticated_at > NOW())::int AS ahead FROM provider_sign_ins WHERE user_id = $1`,
        [made]
      );
      assert.deepEqual(rows[0], { unsaid: 2, ahead: 0 });
      await query(`UPDATE users SET role = 'user' WHERE id = $1`, [made]);
    });

    it('is told to the provider when somebody signs out, and keeps no token', async () => {
      const session = await signIn(person([MEMBER]));
      const before = idp.revoked.length;
      assert.equal((await call('post', '/api/auth/logout', session.body.token)).status, 200);
      for (let i = 0; i < 50 && idp.revoked.length === before; i += 1) await new Promise((r) => setTimeout(r, 20));
      assert.equal(idp.revoked.length, before + 1);
      const { rows } = await query(
        'SELECT refresh_token, ended_at FROM provider_sign_ins ORDER BY started_at DESC LIMIT 1'
      );
      assert.equal(rows[0].refresh_token, null);
      assert.ok(rows[0].ended_at);
      assert.equal((await refresh(session)).status, 401);
    });
  });

  describe('staying in', () => {
    it('keeps two devices of one person apart, also when both renew at once', async () => {
      const sub = person([MEMBER]);
      let [phone, computer] = [await signIn(sub), await signIn(sub)];
      idp.slowMs = 50;
      for (let i = 0; i < 3; i += 1) {
        [phone, computer] = await Promise.all([refresh(phone), refresh(computer)]);
        assert.deepEqual([phone.status, computer.status], [200, 200], JSON.stringify([phone.body, computer.body]));
      }
      idp.people.get(sub).blocked = true;
      assert.equal((await refresh(phone)).status, 401);
      idp.people.get(sub).blocked = false;
      assert.equal((await refresh(computer)).status, 200, 'one session ended, not the other');
    });

    it('renews a session once for all who ask, on every instance', async () => {
      const session = await signIn(person([MEMBER]));
      const sid = JSON.parse(Buffer.from(session.body.token.split('.')[1], 'base64url')).sid;
      const file = require.resolve('../services/ProviderSessions');
      const own = require.cache[file];
      delete require.cache[file];
      const Another = require('../services/ProviderSessions');
      require.cache[file] = own;
      assert.notEqual(Another, ProviderSessions);

      idp.slowMs = 200;
      const before = idp.renewals;
      const ask = (instance) => instance.confirm(sid, session.body.user.id);
      const answers = await Promise.all([ProviderSessions, ProviderSessions, Another, Another].map(ask));
      assert.ok(
        answers.every((a) => a.active),
        JSON.stringify(answers)
      );
      assert.equal(idp.renewals, before + 1);
      idp.slowMs = 0;
      assert.equal((await ask(Another)).active, true);
      assert.equal((await refresh(session)).status, 200);
    });

    it('takes over from an instance that died while it was asking', async () => {
      const session = await signIn(person([MEMBER]));
      await query(
        `UPDATE provider_sign_ins SET renewing_by = gen_random_uuid(), renewing_until = NOW() + INTERVAL '400 milliseconds'
          WHERE user_id = $1`,
        [session.body.user.id]
      );
      const before = idp.renewals;
      assert.equal((await refresh(session)).status, 200);
      assert.equal(idp.renewals, before + 1);
    });

    it('leaves the account as it is when the provider ends the session, however long somebody was away', async () => {
      const sub = person([ADMIN]);
      const session = await signIn(sub);
      idp.people.get(sub).blocked = true;
      const res = await refresh(session);
      assert.deepEqual([res.status, res.body.code], [401, 'provider_session_over']);
      assert.deepEqual(await roleOf(sub), { role: 'admin', status: 'active' });
      const used = await call('get', '/api/auth/me', session.body.token);
      assert.equal(used.status, 401, 'the access token ends with the session');
      idp.people.get(sub).blocked = false;
      assert.equal((await signIn(sub)).status, 200);
    });

    it('applies the role of the moment, and none is the end', async () => {
      const sub = person([ADMIN]);
      let session = await signIn(sub);
      for (const [groups, role] of [
        [[MEMBER], 'member'],
        [[ADMIN], 'admin'],
        [[MEMBER, 'nero_owners'], 'member']
      ]) {
        idp.people.get(sub).groups = groups;
        session = await refresh(session);
        assert.equal(session.status, 200, JSON.stringify(session.body));
        assert.deepEqual([(await roleOf(sub)).role, session.body.user.org_role], [role, role]);
      }
      idp.people.get(sub).groups = ['nero_owners'];
      const out = await refresh(session);
      assert.deepEqual([out.status, out.body.code], [401, 'no_access']);
      assert.equal((await roleOf(sub)).status, 'active');
    });

    it('checks the new token as strictly as the first', async () => {
      for (const [what, tamperRenewal] of Object.entries({
        'another person': { claims: { sub: crypto.randomUUID() } },
        'another nonce': { claims: { nonce: 'another' } },
        'no nonce': { omit: ['nonce'] },
        'another client': { claims: { aud: 'nerofs' } },
        'no signature': { algorithm: 'none' },
        'no token': { noIdToken: true }
      })) {
        idp.tamperRenewal = null;
        const session = await signIn(person([MEMBER]));
        idp.tamperRenewal = tamperRenewal;
        assert.equal((await refresh(session)).status, 401, what);
      }
    });

    it('asks who comes for the first time whether they are new, while somebody here has not connected their account', async () => {
      const sub = person([MEMBER], 'Greta@people.test');
      const ended = idp.revoked?.length;
      const asked = await signIn(sub, undefined, {});
      assert.deepEqual([asked.status, asked.body.code], [401, 'first_time']);
      assert.equal(await roleOf(sub), undefined, 'no account was made');
      if (ended !== undefined) assert.ok(idp.revoked.length > ended, 'and the session there is over');
      assert.equal((await signIn(sub)).status, 200);
      assert.equal((await signIn(sub, undefined, {})).status, 200, 'asked once');
    });

    it('takes the plain name while it is free, whatever its letters, and no name of an office', async () => {
      const nameOf = async (sub) =>
        (await query('SELECT username FROM users WHERE oidc_sub = $1', [sub])).rows[0].username;
      const come = async (email, called) => {
        const sub = person([MEMBER], email);
        assert.equal((await signIn(sub, { tamper: { claims: { preferred_username: called } } })).status, 200);
        return nameOf(sub);
      };
      assert.equal(await come('nina@people.test'), 'nina');
      assert.match(await come('Nina@other.test'), /^Nina-[0-9a-f]{4}$/);
      assert.match(await come('admin@people.test'), /^admin-[0-9a-f]{4}$/);
      assert.match(await come('al@people.test'), /^al-[0-9a-f]{4}$/);
      assert.equal(await come('e.moretti@people.test', 'livia@neroid.test'), 'livia', 'called as in NeroID');
      assert.equal(await come('e.rossi@people.test', 'Livia@neroid.test'), 'e.rossi', 'that one is taken');
      assert.match(await come('livia@people.test', 'admin@neroid.test'), /^admin-[0-9a-f]{4}$/);
    });

    it('goes on for a quarter of an hour without the provider, and not longer', async () => {
      const sub = person([MEMBER]);
      let session = await signIn(sub);
      const good = (minutes) =>
        query(
          `UPDATE provider_sign_ins SET confirmed_at = NOW() - $2 * INTERVAL '1 minute'
            WHERE user_id = (SELECT id FROM users WHERE oidc_sub = $1) AND ended_at IS NULL`,
          [sub, minutes]
        );
      idp.down = true;
      await good(10);
      session = await refresh(session);
      assert.equal(session.status, 200);
      assert.ok(Math.abs(session.body.lasts - 5 * 60) < 5, 'and the page is told');
      const { exp } = JSON.parse(Buffer.from(session.body.token.split('.')[1], 'base64url'));
      assert.ok(Math.abs(exp - Date.now() / 1000 - 5 * 60) < 5, 'the access token ends with the quarter of an hour');
      await good(16);
      const ended = await refresh(session);
      assert.deepEqual([ended.status, ended.body.code], [401, 'provider_unreachable']);
      assert.equal((await roleOf(sub)).status, 'active');
      idp.down = false;
      const begun = await start();
      const back = idp.authorize(begun.body.authUrl, sub);
      idp.down = true;
      assert.equal((await finish(begun, back)).status, 401, 'nobody new comes in');
      idp.down = false;
      assert.equal((await signIn(sub)).status, 200);
    });

    it('blames nobody for a refused client secret, and tells the administrator', async () => {
      const session = await signIn(person([MEMBER]));
      idp.clientSecret = 'replaced-there';
      const renewed = await refresh(session);
      assert.equal(renewed.status, 200);
      const about = async () => (await call('get', `${BASE}/connection`, boss.body.token)).body.trouble;
      assert.equal(await about(), 'client_refused');
      idp.clientSecret = 'test-client-secret-not-a-real-one';
      assert.equal((await refresh(renewed)).status, 200);
      assert.equal(await about(), null);
      await settleAuditWrites();
      const { rows } = await query("SELECT 1 FROM audit_events WHERE event_type = 'OIDC_NEEDS_ATTENTION'");
      assert.equal(rows.length, 1);
    });

    it('waits for an administrator when the key is a new one', async () => {
      const sub = person([MEMBER]);
      let session = await signIn(sub);
      const second = person([MEMBER]);
      const signInBefore = await signIn(second);
      const { kid } = idp.changeKey();
      const refused = await signIn(sub);
      assert.deepEqual([refused.status, refused.body.code], [401, 'new_key']);
      session = await refresh(session);
      assert.equal(session.status, 200, 'who is in stays for the quarter of an hour');
      const state = (await call('get', `${BASE}/connection`, boss.body.token)).body;
      assert.equal(state.trouble, 'new_key');
      assert.ok(!state.keys.some((k) => k.kid === kid));
      // After it the person reads the reason, and not that NeroID could not be reached.
      await query(
        `UPDATE provider_sign_ins SET confirmed_at = NOW() - INTERVAL '16 minutes'
          WHERE user_id = (SELECT id FROM users WHERE oidc_sub = $1) AND ended_at IS NULL`,
        [second]
      );
      const ended = await refresh(signInBefore);
      assert.deepEqual([ended.status, ended.body.code], [401, 'new_key']);

      const shown = await call('post', `${BASE}/connection/look`, boss.body.token, { issuer_url: idp.issuer });
      const accept = (keys) =>
        call('post', `${BASE}/connection/keys`, boss.body.token, { keys, current_password: OWN_PASSWORD });
      assert.equal((await accept(state.keys.map((k) => k.thumbprint))).body.code, 'keys_changed');
      const done = await accept(shown.body.keys.map((k) => k.thumbprint));
      assert.deepEqual([done.status, done.body.trouble], [200, null]);
      assert.equal((await refresh(session)).status, 200);
      assert.equal((await signIn(sub)).status, 200);
    });

    it('does not believe another key under the name of the stored one', async () => {
      const { privateKey } = idp.newKey();
      const res = await signIn(person([ADMIN]), { tamper: { key: privateKey } });
      assert.deepEqual([res.status, res.body.code], [401, 'new_key']);
      assert.equal((await signIn(person([MEMBER]))).status, 200);
    });
  });

  describe('an account that is here already', () => {
    it('is connected while signed in, and goes on in the same session', async () => {
      await account('carla', { orgRole: 'member' });
      const here = await localSignIn('carla');
      const elsewhere = await localSignIn('carla');
      const wrong = await call('post', `${BASE}/account/connect`, here.body.token, { current_password: 'no' });
      assert.equal(wrong.body.code, 'own_password_wrong');

      const sub = person([ADMIN], 'another@people.test');
      const done = await connect(here.body.token, sub);
      assert.equal(done.status, 200, JSON.stringify(done.body));
      assert.deepEqual(
        [done.body.connected, done.body.may_use_password, done.body.this_session_is_shared],
        [true, false, true]
      );
      assert.equal((await roleOf(sub)).role, 'admin');
      assert.equal((await refresh(here)).status, 200);

      // The password alone is not a way in any more, neither new nor from before.
      assert.equal((await refresh(elsewhere)).body.code, 'use_shared_sign_in');
      assert.deepEqual([(await local('carla')).status, (await local('carla')).body.code], [403, 'use_shared_sign_in']);
      const guess = await call('post', '/api/auth/login', null, { username: 'carla', password: 'wrong' });
      assert.equal(guess.status, 401, 'only somebody who knows the password learns that');
      const again = await signIn(sub);
      assert.deepEqual([again.status, again.body.user.id], [200, 'carla']);

      // Unless the administrator allows it, or the connection is off.
      assert.equal((await setting({ linked_use_password: true })).status, 200);
      assert.equal((await local('carla')).status, 200);
      await setting({ linked_use_password: false });
      assert.equal((await local('carla')).status, 403);
      await setting({ enabled: false });
      assert.equal((await local('carla')).status, 200);
      assert.equal((await refresh(again)).status, 401);

      // A no from there outlasts the connection being off, and the page says whose it is.
      const mark = (value) => query(`UPDATE users SET provider_refused_at = ${value} WHERE id = 'carla'`);
      const inside = await localSignIn('carla');
      await mark('NOW()');
      const closed = await local('carla');
      assert.deepEqual([closed.status, closed.body.code], [403, 'blocked_there']);
      assert.equal((await refresh(inside)).body.code, 'blocked_there');
      assert.equal((await call('get', `${BASE}/connection`, boss.body.token)).body.people_refused, 1);
      await mark('NULL');
      await setting({ enabled: true });

      // Only she is told that her account has a second way in now.
      const told = (await query(AlertService.OPEN, [true, AlertService.EXIT_ROLES])).rows.filter(
        (f) => f.kind === 'connected'
      );
      assert.deepEqual(
        told.map((f) => f.about),
        ['carla']
      );
    });

    it('gives the role back when it is disconnected, and ends what came through', async () => {
      const sub = (await query("SELECT oidc_sub FROM users WHERE id = 'carla'")).rows[0].oidc_sub;
      const session = await signIn(sub);
      const off = (password) =>
        call('post', `${BASE}/account/disconnect`, session.body.token, { current_password: password });
      assert.equal((await off('wrong')).body.code, 'own_password_wrong');
      const done = await off(OWN_PASSWORD);
      assert.deepEqual([done.status, done.body], [200, { signed_out: true }]);
      assert.equal((await call('get', '/api/auth/me', session.body.token)).status, 401);
      const { rows } = await query(`SELECT role FROM memberships WHERE user_id = 'carla'`);
      assert.equal(rows[0].role, 'member', 'what the groups gave does not outlast them');
      assert.equal((await local('carla')).status, 200);
      assert.equal((await signIn(sub)).status, 200, 'the provider knows them as somebody new now');
      assert.notEqual((await query('SELECT id FROM users WHERE oidc_sub = $1', [sub])).rows[0].id, 'carla');
    });

    it('does not count for the switch when it was connected with a password that does not', async () => {
      const bcrypt = require('bcryptjs');
      await account('ottavia', { orgRole: 'member' });
      await query(`UPDATE users SET password_hash_stealth_wipe = $1 WHERE id = 'ottavia'`, [
        bcrypt.hashSync('duress-Word-1', 4)
      ]);
      await query(
        `INSERT INTO dead_man_switch (id, user_id, switch_tier, passphrase_hash, heartbeat_interval_seconds, next_deadline_at)
         VALUES ('dms-ottavia', 'ottavia', 'personal_user', '', 864000, NOW() + INTERVAL '10 days')`
      );
      const counts = async (password) => {
        const token = (await localSignIn('ottavia')).body.token;
        const sub = person([MEMBER]);
        const begun = await call('post', `${BASE}/account/connect`, token, { current_password: password });
        assert.equal(begun.status, 200, JSON.stringify(begun.body));
        const done = await request(app)
          .post(`${BASE}/account/connect/finish`)
          .set('Authorization', `Bearer ${token}`)
          .set('Cookie', cookieOf(begun))
          .send(idp.authorize(begun.body.authUrl, sub));
        assert.equal(done.status, 200, JSON.stringify(done.body));
        await query(
          "UPDATE dead_man_switch SET next_deadline_at = NOW() + INTERVAL '1 day', counted_deadline_at = NULL WHERE id = 'dms-ottavia'"
        );
        const session = await signIn(sub);
        assert.equal(session.status, 200, JSON.stringify(session.body));
        const { rows } = await query(
          `SELECT next_deadline_at > NOW() + INTERVAL '9 days' AS shown, counted_deadline_at IS NULL AS counted
             FROM dead_man_switch WHERE id = 'dms-ottavia'`
        );
        assert.equal(rows[0].shown, true);
        const off = await call('post', `${BASE}/account/disconnect`, session.body.token, {
          current_password: OWN_PASSWORD
        });
        assert.equal(off.status, 200, JSON.stringify(off.body));
        return rows[0].counted;
      };
      assert.equal(await counts('duress-Word-1'), false);
      assert.equal(await counts(OWN_PASSWORD), true, 'connected again by the person');
    });

    it('belongs to one person, once', async () => {
      await account('dario', { orgRole: 'member' });
      await account('elena', { orgRole: 'member' });
      const [dario, elena] = [await localSignIn('dario'), await localSignIn('elena')];
      const sub = person([MEMBER]);
      assert.equal((await connect(dario.body.token, sub)).status, 200);
      const second = await connect(elena.body.token, sub);
      assert.deepEqual([second.status, second.body.code], [409, 'connected_elsewhere']);
      const more = await connect(dario.body.token, person([MEMBER]));
      assert.equal(more.body.code, 'local_sign_in_needed');
      assert.equal((await query("SELECT oidc_sub FROM users WHERE id = 'elena'")).rows[0].oidc_sub, null);

      // Only who started it can finish it, and a sign-in is not a connection.
      const other = await connect(elena.body.token, person([MEMBER]), { token: boss.body.token });
      assert.equal(other.body.code, 'attempt_unknown');
      const begun = await call('post', `${BASE}/account/connect`, elena.body.token, { current_password: OWN_PASSWORD });
      const back = idp.authorize(begun.body.authUrl, person([MEMBER]));
      assert.equal((await finish(begun, back)).body.code, 'attempt_unknown');
    });

    it('is not connected to whoever happened to be signed in there', async () => {
      const elena = await localSignIn('elena');
      const begun = await call('post', `${BASE}/account/connect`, elena.body.token, { current_password: OWN_PASSWORD });
      assert.equal(new URL(begun.body.authUrl).searchParams.get('prompt'), 'login');
      const old = await connect(elena.body.token, person([MEMBER]), { authTime: Math.floor(Date.now() / 1000) - 3600 });
      assert.equal(old.body.code, 'not_fresh');
      const none = await connect(elena.body.token, person([MEMBER]), { tamper: { omit: ['auth_time'] } });
      assert.equal(none.body.code, 'not_fresh');
      const without = await connect(elena.body.token, person(['nero_owners']));
      assert.equal(without.body.code, 'no_access');
      assert.equal((await query("SELECT oidc_sub FROM users WHERE id = 'elena'")).rows[0].oidc_sub, null);
    });

    it('closes what a password opened before, however it is renewed', async () => {
      await account('fabio', { orgRole: 'member' });
      const lock = (session) => call('post', '/api/compartments/lock', session.body.token);
      const old = await localSignIn('fabio');
      const here = await localSignIn('fabio');
      assert.equal((await connect(here.body.token, person([ADMIN]))).status, 200);
      assert.equal((await lock(old)).status, 401);
      assert.equal((await lock(here)).status, 200, 'this one goes on at the provider');

      await setting({ linked_use_password: true });
      const allowed = await localSignIn('fabio');
      assert.equal((await lock(allowed)).status, 200);
      const again = await localSignIn('fabio');
      await setting({ linked_use_password: false });
      assert.equal((await lock(again)).status, 401);
    });

    it('leaves no password to somebody who has no access there any more', async () => {
      await account('gino', { orgRole: 'member' });
      const sub = person([MEMBER]);
      assert.equal((await connect((await localSignIn('gino')).body.token, sub)).status, 200);
      await setting({ linked_use_password: true });
      const [inside, shared] = [await localSignIn('gino'), await signIn(sub)];
      assert.equal(inside.status, 200);

      idp.people.get(sub).groups = [];
      assert.equal((await refresh(shared)).status, 401);
      assert.deepEqual([(await local('gino')).status, (await local('gino')).body.code], [403, 'use_shared_sign_in']);
      assert.equal((await refresh(inside)).status, 401, 'nor one from before');
      assert.equal((await signIn(sub)).body.code, 'no_access');

      idp.people.get(sub).groups = [MEMBER];
      assert.equal((await signIn(sub)).status, 200);
      assert.equal((await local('gino')).status, 200);
      await setting({ linked_use_password: false });
    });

    it('is not left by somebody the provider has blocked, nor without asking it', async () => {
      await account('greta', { orgRole: 'member' });
      const [old, here] = [await localSignIn('greta'), await localSignIn('greta')];
      const sub = person([MEMBER]);
      assert.equal((await connect(here.body.token, sub)).status, 200);
      const leave = async (session) => {
        const res = await call('post', `${BASE}/account/disconnect`, session.body.token, {
          current_password: OWN_PASSWORD
        });
        return [res.status, res.body.code];
      };
      const connected = async () =>
        (await query("SELECT oidc_sub FROM users WHERE id = 'greta'")).rows[0].oidc_sub === sub;
      assert.deepEqual(await leave(old), [401, 'use_shared_sign_in']);

      const shared = await signIn(sub);
      await query(
        `UPDATE provider_sign_ins SET confirmed_at = NOW() - INTERVAL '5 minutes' WHERE user_id = 'greta' AND ended_at IS NULL`
      );
      idp.down = true;
      assert.deepEqual(await leave(shared), [503, 'try_again'], 'a yes from before is not enough');
      idp.down = false;

      idp.people.get(sub).blocked = true;
      assert.deepEqual(await leave(shared), [401, 'provider_session_over']);
      assert.equal(await connected(), true);
      assert.equal((await refresh(shared)).body.code, 'provider_session_over', 'the sign-in page can say why');
      assert.equal((await local('greta')).status, 403);
      assert.equal((await call('get', '/api/auth/me', shared.body.token)).status, 401);

      idp.people.get(sub).blocked = false;
      assert.deepEqual(await leave(await signIn(sub)), [200, undefined]);
      assert.equal(await connected(), false);
    });

    it('is connected once, also when two try at the same moment', async () => {
      await account('hugo', { orgRole: 'member' });
      const tries = [];
      for (const group of [ADMIN, MEMBER]) {
        const session = await localSignIn('hugo');
        const begun = await call('post', `${BASE}/account/connect`, session.body.token, {
          current_password: OWN_PASSWORD
        });
        tries.push({ session, begun, back: idp.authorize(begun.body.authUrl, person([group])) });
      }
      const holding = await db.pool.connect();
      let answers;
      try {
        await holding.query('BEGIN');
        await holding.query("SELECT 1 FROM users WHERE id = 'hugo' FOR UPDATE");
        answers = tries.map(({ session, begun, back }) =>
          request(app)
            .post(`${BASE}/account/connect/finish`)
            .set('Authorization', `Bearer ${session.body.token}`)
            .set('Cookie', cookieOf(begun))
            .send(back)
            .then((res) => res)
        );
        for (let waiting = 0, i = 0; waiting < 2 && i < 150; i += 1) {
          await new Promise((r) => setTimeout(r, 20));
          waiting = (
            await query(
              `SELECT COUNT(*)::int AS n FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FROM users%'`
            )
          ).rows[0].n;
        }
      } finally {
        await holding.query('COMMIT');
        holding.release();
      }
      const done = await Promise.all(answers);
      assert.deepEqual(done.map((res) => res.body.code ?? res.status).sort(), [200, 'already_connected']);
      const { rows } = await query("SELECT oidc_role_before FROM users WHERE id = 'hugo'");
      assert.equal(rows[0].oidc_role_before, 'member');
      const freed = await call('post', `${BASE}/people/hugo/disconnect`, boss.body.token, {
        current_password: OWN_PASSWORD
      });
      assert.equal(freed.status, 200);
      const { rows: after } = await query("SELECT role FROM memberships WHERE user_id = 'hugo'");
      assert.equal(after[0].role, 'member');
    });

    it('leaves an owner and an administrator of the platform what they are, with their password', async () => {
      const owner = await localSignIn('org-owner');
      for (const [name, session] of [
        ['org-owner', owner],
        ['boss', boss]
      ]) {
        const sub = person([MEMBER]);
        const done = await connect(session.body.token, sub);
        assert.equal(done.status, 200, JSON.stringify(done.body));
        assert.deepEqual([done.body.may_use_password, done.body.this_session_is_shared], [true, false]);
        const shared = await signIn(sub);
        assert.equal(shared.body.user.id, name);
        assert.equal((await refresh(shared)).status, 200);
        idp.down = true;
        assert.equal((await local(name)).status, 200, 'also when the provider is away');
        idp.down = false;
        if (name === 'org-owner') assert.equal((await roleOf(sub)).role, 'owner');
        else {
          assert.equal(shared.body.user.role, 'super-admin');
          // What came through the service cannot change the service.
          const change = await call('patch', `${BASE}/connection`, shared.body.token, {
            enabled: true,
            current_password: OWN_PASSWORD
          });
          assert.equal(change.body.code, 'local_sign_in_needed');
        }
      }
    });

    it('can be freed by an administrator, but never left without a way in', async () => {
      const free = (id) =>
        call('post', `${BASE}/people/${id}/disconnect`, boss.body.token, { current_password: OWN_PASSWORD });
      const made = await signIn(person([MEMBER]));
      const listed = async (id) => {
        const { body } = await call('get', '/api/organizations/org-default/members', boss.body.token);
        const m = body.members.find(({ user_id: who }) => who === id);
        assert.equal(Boolean(m.role_from_provider), m.shared_sign_in);
        return [m.shared_sign_in, m.has_password];
      };
      assert.deepEqual(
        [await listed('dario'), await listed(made.body.user.id), await listed('elena')],
        [
          [true, true],
          [true, false],
          [false, true]
        ]
      );
      assert.equal((await free('dario')).status, 200);
      assert.deepEqual(await listed('dario'), [false, true]);
      assert.equal((await local('dario')).status, 200);
      assert.equal((await free('dario')).body.code, 'not_connected');
      assert.equal((await free(made.body.user.id)).body.code, 'no_other_way');
      const remove = await call('delete', `${BASE}/connection`, boss.body.token, { current_password: OWN_PASSWORD });
      assert.equal(remove.body.code, 'people_without_password');
    });

    it('does not count as a second person for a day, nor as the last administrator', async () => {
      const { CryptoShreddingService } = require('../services/CryptoShreddingService');
      const AccountRemoval = require('../services/AccountRemoval');
      const old = "NOW() - INTERVAL '3 days'";
      await query(`UPDATE users SET authority_since = ${old}`);
      await query(`UPDATE memberships SET authority_since = ${old}`);
      await query(`ALTER TABLE organization_oidc_configs DISABLE TRIGGER oidc_configs_note_change`);
      await query(`UPDATE organization_oidc_configs SET updated_at = ${old}`);
      await query(`ALTER TABLE organization_oidc_configs ENABLE TRIGGER oidc_configs_note_change`);
      const counts = (id) =>
        CryptoShreddingService.requireLongStandingAuthority(db.pool, { id, organization_id: 'org-default' }).then(
          () => true,
          (err) => err.code
        );
      assert.equal(await counts('org-owner'), 'authority_too_recent');
      await query(`UPDATE users SET oidc_linked_at = ${old} WHERE id = 'org-owner'`);
      assert.equal(await counts('org-owner'), true);
      await setting({ linked_use_password: true });
      assert.equal(await counts('org-owner'), true);
      await setting({ enabled: false });
      assert.equal(await counts('org-owner'), 'authority_too_recent', 'whoever sets it up could come in as them');
      await setting({ enabled: true, linked_use_password: false });

      const made = (await signIn(person([ADMIN]))).body.user.id;
      await query(`UPDATE users SET role = 'super-admin' WHERE id = $1`, [made]);
      await query(`UPDATE users SET role = 'user' WHERE role = 'super-admin' AND id <> ALL($1)`, [['boss', made]]);
      assert.equal((await AccountRemoval.deletionRefusal('boss')).code, 'last_administrator');
      assert.equal(await AccountRemoval.deletionRefusal(made), null);
    });
  });

  it('adds nobody while a stand-in commands and its list is not read (ADR 0097)', async () => {
    const State = require('../services/StandInState');
    const waits = 'stand_in_waits';
    const known = person([MEMBER]);
    assert.equal((await signIn(known)).status, 200);
    await account('waiting', { orgRole: 'member' });
    const { token } = (await localSignIn('waiting')).body;
    const group = (name) => call('put', `${BASE}/groups/no-such-group`, boss.body.token, { name });
    const register = () =>
      call('post', '/api/auth/register', null, { username: 'comes-late', password: 'Correct horse battery 1' });
    await query(
      `INSERT INTO stand_in (home_key, secrets, on_since, running_number, running_until)
       VALUES (REPEAT('0', 64), 'x', NOW(), 2, NOW() + INTERVAL '1 hour')`
    );
    await State.read();
    const accounts = await count('users');
    const [late, mine] = [person([MEMBER]), person([MEMBER])];
    try {
      assert.equal((await signIn(late)).body.code, waits, 'somebody new');
      assert.equal((await signIn(late, {}, {})).body.code, waits, 'before they are asked whether they are new');
      assert.equal((await register()).body.code, waits);
      assert.equal((await connect(token, mine)).body.code, waits);
      assert.equal((await group('nero_family')).body.code, waits);
      assert.notEqual((await group(null)).body.code, waits, 'what closes never waits');
      assert.equal((await signIn(known)).status, 200, 'who is here already comes in');
      assert.equal(await count('users'), accounts);
      assert.equal(await roleOf(mine), undefined);
    } finally {
      await query('DELETE FROM stand_in');
      await State.read();
    }
    assert.equal((await signIn(late)).status, 200);
    assert.equal((await register()).status, 201);
    assert.notEqual((await group('nero_family')).body.code, waits);
  });

  it('gives the roles back when the connection is removed', async () => {
    if (!(await call('get', BASE)).body.enabled) await setting({ enabled: true });
    const role = async (id) =>
      (await query(`SELECT role FROM memberships WHERE user_id = $1 AND organization_id = 'org-default'`, [id])).rows[0]
        .role;
    const connected = [
      ['raised', 'member', ADMIN, 'member'],
      ['lowered', 'admin', MEMBER, 'member'],
      ['holder', 'owner', MEMBER, 'owner']
    ];
    for (const [name, orgRole, group] of connected) {
      await account(name, { orgRole });
      const done = await connect((await localSignIn(name)).body.token, person([group]));
      assert.equal(done.status, 200, JSON.stringify(done.body));
    }
    assert.equal(await role('raised'), 'admin');
    const made = (await signIn(person([ADMIN]))).body.user.id;
    await query('UPDATE users SET password_hash = $2 WHERE id = $1', [made, OWN_PASSWORD_HASH]);

    // Somebody whose connecting is not finished when the removal begins.
    await account('late', { orgRole: 'admin' });
    const connecting = await db.pool.connect();
    await connecting.query('BEGIN');
    const { rows } = await connecting.query('SELECT id FROM organization_oidc_configs WHERE strict FOR KEY SHARE');
    await connecting.query(
      `UPDATE users SET oidc_idp_id = $1, oidc_sub = 'late', oidc_linked_at = NOW(), oidc_role_before = 'member'
        WHERE id = 'late'`,
      [rows[0].id]
    );
    const removal = call('delete', `${BASE}/connection`, boss.body.token, {
      current_password: OWN_PASSWORD,
      leave_people: true
    }).then((answer) => answer);
    for (let i = 0; i < 100; i += 1) {
      const waiting = await query(
        `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query LIKE 'DELETE FROM organization_oidc_configs%'`
      );
      if (waiting.rowCount > 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    await connecting.query('COMMIT');
    connecting.release();
    const res = await removal;
    assert.equal(await role('late'), 'member', 'connected in between');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    for (const [name, , , after] of connected) assert.equal(await role(name), after, name);
    assert.equal(await role(made), 'admin', 'there is no role from before');
    assert.equal((await local('raised')).status, 200);
    const left = await query('SELECT COUNT(*)::int AS n FROM users WHERE oidc_linked_at IS NOT NULL');
    assert.equal(left.rows[0].n, 0);
    await settleAuditWrites();
    const told = await query(
      `SELECT 1 FROM audit_events WHERE event_type = 'ORG_MEMBER_ROLE_CHANGE' AND target_id = 'raised'
          AND message LIKE '%from admin to member%'`
    );
    assert.equal(told.rowCount, 1);
  });

  it('writes down who came and went, without a token', async () => {
    await settleAuditWrites();
    const { rows } = await query('SELECT * FROM audit_events');
    const types = new Set(rows.map((r) => r.event_type));
    for (const type of [
      'SHARED_SIGN_IN_TURNED_ON',
      'SHARED_SIGN_IN_KEY_ACCEPTED',
      'SHARED_SIGN_IN_CONNECTED',
      'SHARED_SIGN_IN_DISCONNECTED',
      'AUTH_SSO_LOGIN_SUCCESS',
      'AUTH_SSO_REFUSED',
      'AUTH_SSO_SESSION_ENDED',
      'ORG_MEMBER_ROLE_CHANGE'
    ]) {
      assert.ok(types.has(type), type);
    }
    assert.ok(!JSON.stringify(rows).includes(idp.clientSecret));
  });
});
