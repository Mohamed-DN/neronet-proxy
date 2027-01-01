const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const crypto = require('node:crypto');
const request = require('supertest');
const { refreshCookie } = require('./helpers/refreshCookie');
const jwt = require('jsonwebtoken');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { setupTestDatabase } = require('./helpers/db');
const AccountRemoval = require('../services/AccountRemoval');
const { settleAuditWrites } = require('../utils/audit');
const { createApp } = require('../server');

/**
 * OIDC sign-in against a real, local identity provider: discovery, JWKS, a token
 * endpoint that checks client credentials, PKCE and single-use codes, and signs ID
 * tokens with its own RSA key. The console has to redeem codes and verify tokens for
 * any of this to pass; a registry of fake users inside the service would not.
 */

const CLIENT_ID = 'neronet-console-client';
const CLIENT_SECRET = 'test-client-secret-not-a-real-one';
const REDIRECT_URI = 'http://localhost:8081/auth/callback';

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function startIdentityProvider() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = 'idp-key-1';
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' };

  const codes = new Map(); // code -> { claims, redirectUri, codeChallenge, nonce, tamper }
  const refreshTokens = new Map(); // refresh token -> sub
  const disabled = new Set(); // sub
  let issuer = null;

  function json(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  function clientAuthenticated(req) {
    const header = req.headers.authorization || '';
    if (!header.startsWith('Basic ')) return false;
    const [id, secret] = Buffer.from(header.slice(6), 'base64').toString().split(':').map(decodeURIComponent);
    return id === CLIENT_ID && secret === CLIENT_SECRET;
  }

  function newRefreshToken(sub) {
    const token = b64url(crypto.randomBytes(24));
    refreshTokens.set(token, sub);
    return token;
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, issuer);
    if (req.method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
      return json(res, 200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        token_endpoint_auth_methods_supported: ['client_secret_basic']
      });
    }
    if (req.method === 'GET' && url.pathname === '/jwks') {
      return json(res, 200, { keys: [jwk] });
    }
    if (req.method === 'POST' && url.pathname === '/token') {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        const form = new URLSearchParams(raw);
        if (!clientAuthenticated(req)) return json(res, 401, { error: 'invalid_client' });

        if (form.get('grant_type') === 'authorization_code') {
          const entry = codes.get(form.get('code'));
          codes.delete(form.get('code'));
          if (!entry) return json(res, 400, { error: 'invalid_grant' });
          if (form.get('redirect_uri') !== entry.redirectUri) return json(res, 400, { error: 'invalid_grant' });
          const challenge = b64url(
            crypto
              .createHash('sha256')
              .update(form.get('code_verifier') || '')
              .digest()
          );
          if (challenge !== entry.codeChallenge) return json(res, 400, { error: 'invalid_grant' });

          const t = entry.tamper || {};
          const idToken = jwt.sign({ ...entry.claims, nonce: t.nonce || entry.nonce }, t.key || privateKey, {
            algorithm: 'RS256',
            keyid: kid,
            issuer,
            audience: t.audience || CLIENT_ID,
            expiresIn: '5m'
          });
          return json(res, 200, {
            access_token: b64url(crypto.randomBytes(16)),
            token_type: 'Bearer',
            id_token: idToken,
            refresh_token: newRefreshToken(entry.claims.sub)
          });
        }

        if (form.get('grant_type') === 'refresh_token') {
          const sub = refreshTokens.get(form.get('refresh_token'));
          refreshTokens.delete(form.get('refresh_token'));
          if (!sub || disabled.has(sub)) return json(res, 400, { error: 'invalid_grant' });
          return json(res, 200, { access_token: 'x', token_type: 'Bearer', refresh_token: newRefreshToken(sub) });
        }

        return json(res, 400, { error: 'unsupported_grant_type' });
      });
      return undefined;
    }
    return json(res, 404, { error: 'not_found' });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      issuer = `http://127.0.0.1:${server.address().port}`;
      resolve({
        get issuer() {
          return issuer;
        },
        // What the provider does when the user signs in at authUrl: remember the
        // request and hand back a code for the browser to carry to the console.
        authorize(authUrl, claims, tamper) {
          const params = new URL(authUrl).searchParams;
          assert.strictEqual(params.get('client_id'), CLIENT_ID);
          assert.strictEqual(params.get('code_challenge_method'), 'S256');
          const code = b64url(crypto.randomBytes(16));
          codes.set(code, {
            claims,
            redirectUri: params.get('redirect_uri'),
            codeChallenge: params.get('code_challenge'),
            nonce: params.get('nonce'),
            tamper
          });
          return { code, state: params.get('state') };
        },
        disable(sub) {
          disabled.add(sub);
        },
        close() {
          return new Promise((r) => server.close(r));
        }
      });
    });
  });
}

describe('OIDC sign-in', () => {
  let dbHelper;
  let pool;
  let app;
  let idp;
  let OidcService;
  const orgId = 'org-sso-test-01';

  before(async () => {
    dbHelper = await setupTestDatabase();
    pool = dbHelper.pool;
    app = createApp();
    OidcService = require('../services/OidcService');
    if (OidcService.resetCaches) OidcService.resetCaches();

    idp = await startIdentityProvider();

    await pool.query(
      `INSERT INTO organizations (id, name, slug) VALUES ($1, 'SSO Enterprise Org', 'sso-enterprise')
       ON CONFLICT (id) DO NOTHING`,
      [orgId]
    );
    await OidcService.saveOidcConfig(orgId, {
      issuerUrl: idp.issuer,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      groupMappings: {
        'idp-global-admins': 'super-admin',
        'idp-org-admins': 'admin',
        'idp-net-admins': 'network_admin',
        'idp-compliance': 'auditor',
        'idp-general': 'member'
      },
      defaultRole: 'member',
      enabled: true
    });
  });

  after(async () => {
    if (idp) await idp.close();
    if (dbHelper) await dbHelper.cleanup();
  });

  async function startSignIn() {
    const res = await request(app)
      .get('/api/auth/oidc/authorize')
      .query({ organization_id: orgId, redirect_uri: REDIRECT_URI });
    assert.strictEqual(res.status, 200);
    return { ...res.body, setCookie: res.headers['set-cookie'][0] };
  }

  /** The callback as the browser holding `cookie` sends it; null is a browser that started nothing. */
  function finish({ code, state }, setCookie) {
    const call = request(app).post('/api/auth/oidc/callback');
    if (setCookie) call.set('Cookie', setCookie.split(';')[0]);
    return call.send({ organization_id: orgId, code, state, redirect_uri: REDIRECT_URI });
  }

  async function signIn(claims, tamper) {
    const { authUrl, setCookie } = await startSignIn();
    return finish(idp.authorize(authUrl, claims, tamper), setCookie);
  }

  async function membershipRole(sub) {
    const res = await pool.query(
      `SELECT m.role FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE u.oidc_sub = $1 AND m.organization_id = $2`,
      [sub, orgId]
    );
    return res.rows[0] ? res.rows[0].role : null;
  }

  it('maps groups by precedence, and never to a platform role for an organisation', () => {
    const mappings = { 'g-admin': 'admin', 'g-net': 'network_admin', 'g-audit': 'auditor', 'g-super': 'super-admin' };

    assert.strictEqual(OidcService.mapGroupsToRole(['g-net'], mappings), 'network_admin');
    assert.strictEqual(OidcService.mapGroupsToRole(['g-audit', 'g-super', 'g-net'], mappings), 'super-admin');
    assert.strictEqual(OidcService.mapGroupsToRole(['unknown'], mappings, 'member'), 'member');

    assert.strictEqual(OidcService.mapGroupsToOrgRole(['g-audit', 'g-super', 'g-net'], mappings), 'network_admin');
    assert.strictEqual(OidcService.mapGroupsToOrgRole(['g-super'], mappings), 'member');
    assert.strictEqual(OidcService.mapGroupsToOrgRole([], {}, 'super-admin'), 'member');
  });

  it('sends the browser to the provider with PKCE and a nonce, and keeps the verifier', async () => {
    const body = await startSignIn();
    const url = new URL(body.authUrl);

    assert.strictEqual(url.origin + url.pathname, `${idp.issuer}/authorize`);
    assert.strictEqual(url.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(url.searchParams.get('code_challenge'));
    assert.ok(url.searchParams.get('nonce'));
    assert.strictEqual(url.searchParams.get('state'), body.state);
    assert.strictEqual(body.codeVerifier, undefined, 'the PKCE verifier must not leave the server');
  });

  it('sends nobody elsewhere with the answer', async () => {
    for (const away of ['https://elsewhere.example/auth/callback', 'http://localhost:8081.elsewhere.example/']) {
      const res = await request(app)
        .get('/api/auth/oidc/authorize')
        .query({ organization_id: orgId, redirect_uri: away });
      assert.deepStrictEqual([res.status, res.body.authUrl], [400, undefined], away);
    }
  });

  it('provisions the account with the mapped organisation role', async () => {
    const res = await signIn({
      sub: 'idp-sub-alice',
      email: 'alice@enterprise.test',
      groups: ['idp-org-admins', 'idp-general']
    });

    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.ok(res.body.token);
    assert.strictEqual(res.body.mappedRole, 'admin');
    assert.strictEqual(res.body.user.role, 'user', 'platform role stays user');

    const row = (await pool.query('SELECT * FROM users WHERE oidc_sub = $1', ['idp-sub-alice'])).rows[0];
    assert.strictEqual(row.organization_id, orgId);
    assert.strictEqual(row.role, 'user');
    assert.strictEqual(await membershipRole('idp-sub-alice'), 'admin');
  });

  it('gives a newcomer no role that a policy test refuses, and lets nobody in where being a member is refused', async () => {
    const { rows: owners } = await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id)
       VALUES ('usr-sso-first', 'sso-first', 'sso-first', 'x', 'user', $1) RETURNING id`,
      [orgId]
    );
    const node = (id, n) =>
      pool.query(
        `INSERT INTO nodes (id, organization_id, name, overlay_ipv4, overlay_ipv6, public_key, role, is_healthy, user_id)
         VALUES ($1, $2, $1, $3, $4, $1, 'CLIENT_ORIGIN', TRUE, $5)`,
        [id, orgId, `100.64.62.${n}`, `fd00:62::${n}`, owners[0].id]
      );
    await node('node-sso-nas', 1);
    await node('node-sso-pc', 2);
    // Whoever arrives owns a device the moment the account is there, so a test has something to measure.
    await pool.query(`
      CREATE FUNCTION sso_gift() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN UPDATE nodes SET person_user_id = NEW.id WHERE id = 'node-sso-pc'; RETURN NULL; END $f$;
      CREATE TRIGGER sso_gift AFTER INSERT ON users FOR EACH ROW EXECUTE FUNCTION sso_gift();`);
    await pool.query(
      `INSERT INTO acl_policy_tests (id, organization_id, source_ip, destination_ip, protocol, port, expect)
       VALUES ('tst-sso', $1, '100.64.62.2', '100.64.62.1', 'TCP', 2342, 'DROP')`,
      [orgId]
    );
    await require('../services/AccessGroups').list(orgId, { sight: 'standard' });
    const opens = async (follows) => {
      await pool.query("DELETE FROM acl_rules WHERE id = 'rule-sso'");
      await pool.query(
        `INSERT INTO acl_rules (id, organization_id, action, source_group_id, source_cidr, destination_cidr, protocol, port_start, port_end, priority)
         SELECT 'rule-sso', organization_id, 'ACCEPT', id, '100.64.0.0/32', '100.64.62.1/32', 'TCP', 2342, 2342, 10
           FROM access_groups WHERE organization_id = $1 AND follows = $2`,
        [orgId, follows]
      );
    };
    const arrive = (who) =>
      signIn({ sub: `idp-sub-${who}`, email: `${who}@enterprise.test`, groups: ['idp-org-admins'] });
    try {
      await opens('admins');
      const lower = await arrive('nora');
      assert.strictEqual(lower.status, 200, JSON.stringify(lower.body));
      assert.strictEqual(await membershipRole('idp-sub-nora'), 'member');

      await opens('users');
      const out = await arrive('otto');
      assert.deepStrictEqual([out.status >= 400, out.body.token], [true, undefined], JSON.stringify(out.body));
      const { rowCount } = await pool.query("SELECT 1 FROM users WHERE oidc_sub = 'idp-sub-otto'");
      assert.strictEqual(rowCount, 0, 'no account is left behind');
      await settleAuditWrites();
      const { rows } = await pool.query(
        "SELECT message FROM audit_events WHERE event_type = 'ACCESS_TESTS_FAILED' AND organization_id = $1 ORDER BY created_at",
        [orgId]
      );
      assert.match(rows[0].message, /did not get the role admin/);
      assert.match(rows[1].message, /did not get the role member/);

      await pool.query("DELETE FROM acl_policy_tests WHERE id = 'tst-sso'");
      assert.strictEqual((await arrive('otto')).status, 200);
      assert.strictEqual(await membershipRole('idp-sub-otto'), 'admin');
    } finally {
      await pool.query('DROP TRIGGER sso_gift ON users; DROP FUNCTION sso_gift();');
      await pool.query("DELETE FROM acl_rules WHERE id = 'rule-sso'");
      await pool.query("DELETE FROM acl_policy_tests WHERE id = 'tst-sso'");
      await pool.query("DELETE FROM nodes WHERE id IN ('node-sso-nas', 'node-sso-pc')");
    }
  });

  it('follows group changes on the next sign-in', async () => {
    const res = await signIn({ sub: 'idp-sub-alice', email: 'alice@enterprise.test', groups: ['idp-compliance'] });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.mappedRole, 'auditor');
    assert.strictEqual(await membershipRole('idp-sub-alice'), 'auditor');
  });

  it("does not let an organisation's provider grant platform super-admin", async () => {
    const res = await signIn({
      sub: 'idp-sub-mallory',
      email: 'mallory@enterprise.test',
      groups: ['idp-global-admins']
    });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.user.role, 'user');
    const row = (await pool.query('SELECT role FROM users WHERE oidc_sub = $1', ['idp-sub-mallory'])).rows[0];
    assert.strictEqual(row.role, 'user');
  });

  it('refuses a code the provider never issued', async () => {
    const { state, setCookie } = await startSignIn();
    const usersBefore = (await pool.query('SELECT count(*) AS n FROM users')).rows[0].n;

    const res = await finish({ code: 'made-up-code', state }, setCookie);

    assert.strictEqual(res.status, 401);
    assert.strictEqual(res.body.token, undefined);
    assert.strictEqual((await pool.query('SELECT count(*) AS n FROM users')).rows[0].n, usersBefore);
  });

  it('refuses an ID token signed by another key', async () => {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const res = await signIn({ sub: 'idp-sub-forged', email: 'forged@enterprise.test' }, { key: privateKey });
    assert.strictEqual(res.status, 401);
  });

  it('refuses an ID token issued for another client', async () => {
    const res = await signIn({ sub: 'idp-sub-aud', email: 'aud@enterprise.test' }, { audience: 'some-other-client' });
    assert.strictEqual(res.status, 401);
  });

  it('refuses an ID token whose nonce belongs to another sign-in', async () => {
    const res = await signIn({ sub: 'idp-sub-nonce', email: 'nonce@enterprise.test' }, { nonce: 'replayed' });
    assert.strictEqual(res.status, 401);
  });

  it('refuses a state it did not issue, and a state used twice', async () => {
    const { authUrl, setCookie } = await startSignIn();
    assert.strictEqual((await finish({ code: 'any', state: 'forged-state' }, setCookie)).status, 401);

    const answer = idp.authorize(authUrl, { sub: 'idp-sub-once', email: 'once@enterprise.test' });
    assert.strictEqual((await finish(answer, setCookie)).status, 200);
    assert.strictEqual((await finish(answer, setCookie)).status, 401);
  });

  it('finishes a sign-in only in the browser that started it', async () => {
    const mine = await startSignIn();
    const other = await startSignIn();
    assert.match(mine.setCookie, /HttpOnly/i);
    assert.match(mine.setCookie, /SameSite=Strict/i);
    assert.strictEqual(mine.pending, undefined);
    assert.ok(!mine.setCookie.includes(mine.state), 'the cookie is sealed');

    const answer = idp.authorize(mine.authUrl, { sub: 'idp-sub-browser', email: 'browser@enterprise.test' });
    assert.strictEqual((await finish(answer, null)).status, 401);
    assert.strictEqual((await finish(answer, other.setCookie)).status, 401);
    const changed = mine.setCookie.replace(/=(.)/, (_, first) => (first === 'A' ? '=B' : '=A'));
    assert.strictEqual((await finish(answer, changed)).status, 401);
    assert.strictEqual((await finish(answer, mine.setCookie)).status, 200);
  });

  it('finishes a sign-in after a restart of the server', async () => {
    const { authUrl, setCookie } = await startSignIn();
    OidcService.resetCaches();
    const answer = idp.authorize(authUrl, { sub: 'idp-sub-restart', email: 'restart@enterprise.test' });
    assert.strictEqual((await finish(answer, setCookie)).status, 200);
  });

  it('asks for the second factor this server requires, and opens no session before it', async () => {
    const claims = { sub: 'idp-sub-mfa', email: 'mfa@enterprise.test', groups: [] };
    assert.strictEqual((await signIn(claims)).status, 200);
    const TotpService = require('../services/TotpService');
    const { CryptoShreddingService } = require('../services/CryptoShreddingService');
    const secret = TotpService.generateSecret(20);
    await pool.query('UPDATE users SET totp_enabled = TRUE, totp_secret = $1 WHERE oidc_sub = $2', [
      await CryptoShreddingService.sealForOrg(orgId, secret),
      claims.sub
    ]);

    const first = await signIn(claims);
    assert.strictEqual(first.status, 200);
    assert.strictEqual(first.body.mfa_required, true);
    assert.strictEqual(first.body.token, undefined);
    assert.ok(!(first.headers['set-cookie'] || []).some((c) => /^(token|refreshToken)=[^;]/.test(c)));

    const second = await request(app)
      .post('/api/auth/mfa/verify')
      .send({ mfa_token: first.body.mfa_token, code: TotpService.generateTotp(secret) });
    assert.strictEqual(second.status, 200, JSON.stringify(second.body));
    assert.ok(second.body.token);
  });

  it('keeps out somebody removed from the organisation who still has an account elsewhere', async () => {
    const claims = { sub: 'idp-sub-removed', email: 'removed@enterprise.test', groups: ['idp-org-admins'] };
    assert.strictEqual((await signIn(claims)).status, 200);
    await pool.query(
      `DELETE FROM memberships WHERE organization_id = $1 AND user_id = (SELECT id FROM users WHERE oidc_sub = $2)`,
      [orgId, claims.sub]
    );
    await pool.query("UPDATE users SET organization_id = 'org-default' WHERE oidc_sub = $1", [claims.sub]);

    assert.strictEqual((await signIn(claims)).status, 401);
    assert.strictEqual(await membershipRole(claims.sub), null);
  });

  it('opens no session in the organisation somebody works in now', async () => {
    const claims = { sub: 'idp-sub-moved', email: 'moved@enterprise.test', groups: ['idp-general'] };
    assert.strictEqual((await signIn(claims)).status, 200);
    await pool.query("INSERT INTO organizations (id, name, slug) VALUES ('org-moved-to', 'Moved to', 'org-moved-to')");
    await pool.query("UPDATE users SET organization_id = 'org-moved-to' WHERE oidc_sub = $1", [claims.sub]);
    assert.strictEqual((await signIn(claims)).status, 401, 'still a member of the first, whose provider this is');
    await pool.query('UPDATE users SET organization_id = $2 WHERE oidc_sub = $1', [claims.sub, orgId]);
    assert.strictEqual((await signIn(claims)).status, 200);
  });

  it('does not bring back an account that was deleted, until an owner says so', async () => {
    const claims = { sub: 'idp-sub-deleted', email: 'deleted@enterprise.test', groups: ['idp-org-admins'] };
    assert.strictEqual((await signIn(claims)).status, 200);
    const { id } = (await pool.query('SELECT id FROM users WHERE oidc_sub = $1', [claims.sub])).rows[0];
    await AccountRemoval.deleteAccount(id, { id: null, username: 'an administrator' });
    assert.strictEqual((await signIn(claims)).status, 401);
    assert.strictEqual(await membershipRole(claims.sub), null);

    const forget = async (role) => {
      const user = `usr-forget-${role}`;
      await pool.query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id)
         VALUES ($1::text, $1::text, $1::text || '@enterprise.test', 'x', 'user', $2)`,
        [user, orgId]
      );
      await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
        `mem-${user}`,
        user,
        orgId,
        role
      ]);
      const token = await issueConsoleTestToken({ id: user, username: user, role: 'user', organization_id: orgId });
      return request(app)
        .delete(`/api/organizations/${orgId}/removed-sign-ins`)
        .set('Authorization', `Bearer ${token}`);
    };
    assert.strictEqual((await forget('admin')).status, 403);
    assert.strictEqual((await signIn(claims)).status, 401);
    const done = await forget('owner');
    assert.deepStrictEqual([done.status, done.body], [200, { forgotten: 1 }]);
    assert.strictEqual((await signIn(claims)).status, 200);
  });

  it('an owner decides about the deleted people of their own organisation only', async () => {
    const claims = { sub: 'idp-sub-gone', email: 'gone@enterprise.test', groups: ['idp-general'] };
    assert.strictEqual((await signIn(claims)).status, 200);
    const { id } = (await pool.query('SELECT id FROM users WHERE oidc_sub = $1', [claims.sub])).rows[0];
    await AccountRemoval.deleteAccount(id, { id: null, username: 'an administrator' });

    await pool.query("INSERT INTO organizations (id, name, slug) VALUES ('org-next', 'Next', 'next')");
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id)
       VALUES ('usr-next', 'usr-next', 'next@enterprise.test', 'x', 'user', 'org-next')`
    );
    await pool.query(
      "INSERT INTO memberships (id, user_id, organization_id, role) VALUES ('mem-next', 'usr-next', 'org-next', 'owner')"
    );
    const token = await issueConsoleTestToken({
      id: 'usr-next',
      username: 'usr-next',
      role: 'user',
      organization_id: 'org-next'
    });
    const forget = (org) =>
      request(app).delete(`/api/organizations/${org}/removed-sign-ins`).set('Authorization', `Bearer ${token}`);
    assert.strictEqual((await forget(orgId)).status, 404);
    assert.strictEqual((await signIn(claims)).status, 401);
    assert.deepStrictEqual((await forget('org-next')).body, { forgotten: 0 });
  });

  it('leaves an owner the owner, whatever the groups say', async () => {
    const claims = { sub: 'idp-sub-owner', email: 'owner@enterprise.test', groups: ['idp-general'] };
    assert.strictEqual((await signIn(claims)).status, 200);
    await pool.query(
      `UPDATE memberships SET role = 'owner' WHERE organization_id = $1
          AND user_id = (SELECT id FROM users WHERE oidc_sub = $2)`,
      [orgId, claims.sub]
    );
    const res = await signIn(claims);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.mappedRole, 'owner');
    assert.strictEqual(await membershipRole(claims.sub), 'owner');
  });

  it('never takes over an existing account by e-mail address', async () => {
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id)
       VALUES ('usr-local-victim', 'localvictim', 'victim@elsewhere.test', 'hash', 'super-admin', 'org-default')`
    );

    const res = await signIn({ sub: 'idp-sub-claims-victim', email: 'victim@elsewhere.test', groups: [] });

    assert.strictEqual(res.status, 401);
    const row = (await pool.query("SELECT * FROM users WHERE id = 'usr-local-victim'")).rows[0];
    assert.strictEqual(row.organization_id, 'org-default');
    assert.strictEqual(row.role, 'super-admin');
    assert.strictEqual(row.oidc_sub, null);
  });

  it('gives a new account a placeholder when the provider sends no usable address', async () => {
    for (const [sub, email] of [
      ['idp-sub-odd-1', 'not an address'],
      ['idp-sub-odd-2', 'somebody@sovereign.local']
    ]) {
      assert.strictEqual((await signIn({ sub, email, groups: [] })).status, 200);
      const { rows } = await pool.query('SELECT email FROM users WHERE oidc_sub = $1', [sub]);
      assert.match(rows[0].email, /^oidc-[0-9a-f]+@sso\.invalid$/);
    }
  });

  it('ends the session, and only that, when the provider has deactivated the user', async () => {
    const login = await signIn({ sub: 'idp-sub-bob', email: 'bob@enterprise.test', groups: ['idp-general'] });
    assert.strictEqual(login.status, 200);

    const ok = await request(app)
      .post('/api/auth/refresh')
      .send({ refreshToken: refreshCookie(login) });
    assert.strictEqual(ok.status, 200, 'refresh works while the provider still knows the user');

    idp.disable('idp-sub-bob');

    const refused = await request(app)
      .post('/api/auth/refresh')
      .send({ refreshToken: refreshCookie(ok) });
    assert.strictEqual(refused.status, 401);
    assert.strictEqual(refused.body.code, 'provider_session_over');

    // The same answer comes for a token that ran out: it says nothing about the account.
    const row = (await pool.query('SELECT status FROM users WHERE oidc_sub = $1', ['idp-sub-bob'])).rows[0];
    assert.strictEqual(row.status, 'active');
  });

  it('goes on with a provider that gives no refresh token', async () => {
    const login = await signIn({ sub: 'idp-sub-plain', email: 'plain@enterprise.test', groups: [] });
    await pool.query(
      `UPDATE provider_sign_ins SET refresh_token = NULL, confirmed_at = NOW() - INTERVAL '3 hours' WHERE sub = $1`,
      ['idp-sub-plain']
    );
    const res = await request(app)
      .post('/api/auth/refresh')
      .send({ refreshToken: refreshCookie(login) });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
  });

  it('does not lift a local suspension when the user signs in at the provider', async () => {
    await pool.query("UPDATE users SET status = 'suspended' WHERE oidc_sub = 'idp-sub-alice'");

    const res = await signIn({ sub: 'idp-sub-alice', email: 'alice@enterprise.test', groups: ['idp-org-admins'] });

    assert.strictEqual(res.status, 401);
    const row = (await pool.query('SELECT status FROM users WHERE oidc_sub = $1', ['idp-sub-alice'])).rows[0];
    assert.strictEqual(row.status, 'suspended');
  });
});
