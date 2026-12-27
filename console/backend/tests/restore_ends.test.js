// What a restore ends: a backup holds invitations, enrolment keys and sessions that were used or ended after it was made.
// Devices, and the key that the server's own configuration names, go on.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { settle } = require('./helpers/settle');
const { createApp } = require('../server');
const { closeValkey } = require('../db/valkey');
const { settleAuditWrites } = require('../utils/audit');
const ConsoleSessionService = require('../services/ConsoleSessionService');
const PreAuthKeyService = require('../services/PreAuthKeyService');

const ORG = 'org-restore';
const OWNER = 'usr-restore-owner';
const BOOTSTRAP = `nnk1_${crypto.randomBytes(32).toString('hex')}`;

describe('what a restore ends', () => {
  let db, pool, app;

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    await pool.query(`INSERT INTO organizations (id, name, slug, default_policy) VALUES ($1, $1, $1, 'deny')`, [ORG]);
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id)
       VALUES ($1, $1, 'owner@restore.test', 'hash', 'user', $2)`,
      [OWNER, ORG]
    );
    await pool.query(`INSERT INTO memberships (id, user_id, organization_id, role) VALUES ('mem-r', $1, $2, 'owner')`, [
      OWNER,
      ORG
    ]);
    await PreAuthKeyService.ensureBootstrapKey(BOOTSTRAP, OWNER);
  });
  after(async () => {
    await settleAuditWrites();
    await closeValkey();
    await db.cleanup();
  });

  const signIn = () => issueConsoleTestToken({ sub: OWNER, id: OWNER, username: OWNER, organization_id: ORG });
  const asOwner = (token) => ({ Authorization: `Bearer ${token}` });
  const invite = async (token) => {
    const res = await request(app).post(`/api/organizations/${ORG}/invitations`).set(asOwner(token)).send({});
    assert.strictEqual(res.status, 201, res.text);
    return res.body;
  };
  const accept = (secret, username) =>
    request(app)
      .post('/api/invitations/accept')
      .send({ token: secret, username, password: 'Correct horse battery 1', email: `${username}@restore.test` });
  const enrol = async (secret) => (await PreAuthKeyService.validateAndConsumePreAuthKey(secret)).ok;
  const secretOf = (body) => body.token || body.invitation.token;

  it('ends open invitations, enrolment keys and console sessions, and says so', async (t) => {
    const token = await signIn();
    const [first, open] = [await invite(token), await invite(token)];
    assert.strictEqual((await accept(secretOf(first), 'before-the-backup')).status, 201);
    const key = () => PreAuthKeyService.createPreAuthKey({ ownerId: OWNER, organizationId: ORG, isReusable: true });
    const reusable = await key();
    const user = (await pool.query('SELECT * FROM users WHERE id = $1', [OWNER])).rows[0];
    const session = await ConsoleSessionService.issueSession({ user, ipAddress: '127.0.0.1' });
    const list = () => request(app).get(`/api/organizations/${ORG}/invitations`).set(asOwner(session.token));

    await pool.query(
      `INSERT INTO nodes (id, name, public_key, user_id, organization_id, overlay_ipv4, overlay_ipv6)
       VALUES ('node-r', 'laptop', $1, $2, $3, '100.64.0.77', 'fd00::77')`,
      [crypto.randomBytes(32).toString('hex'), OWNER, ORG]
    );
    await pool.query(
      `INSERT INTO node_credentials (id, node_id, token_hash, expires_at)
       VALUES ('cred-r', 'node-r', 'hash-r', NOW() + INTERVAL '1 day')`
    );
    await pool.query(
      `INSERT INTO app_sessions (id, user_id, organization_id, installation_public_key, signing_public_key, node_id,
         platform, device_name, scopes, access_hash, access_expires_at, refresh_hash, refresh_expires_at, auth_epoch,
         absolute_expires_at)
       SELECT 'aps-r', id, $2, repeat('a', 64), repeat('b', 64), 'node-r', 'linux', 'laptop', ARRAY['app:self'], 'a',
         NOW() + INTERVAL '1 hour', 'r', NOW() + INTERVAL '1 day', console_auth_epoch, NOW() + INTERVAL '30 days'
         FROM users WHERE id = $1`,
      [OWNER, ORG]
    );
    const devices = async () =>
      (
        await pool.query(
          `SELECT (SELECT to_jsonb(s) FROM app_sessions s WHERE id = 'aps-r') AS app,
                  (SELECT to_jsonb(c) FROM node_credentials c WHERE id = 'cred-r') AS node,
                  (SELECT console_auth_epoch FROM users WHERE id = $1) AS epoch`,
          [OWNER]
        )
      ).rows[0];
    const devicesBefore = await devices();

    if (settle() === null) return t.skip('no psql here');
    assert.strictEqual((await list()).status, 200, 'a server that was only off keeps its sessions');
    assert.strictEqual(await enrol(reusable.secret), true, 'and its keys');

    const said = settle('--restored');

    assert.strictEqual((await accept(secretOf(open), 'after-the-restore')).status, 400, 'an open invitation');
    assert.strictEqual(await enrol(reusable.secret), false, 'an enrolment key');
    assert.strictEqual((await list()).status, 401, 'a console session');
    await assert.rejects(
      ConsoleSessionService.rotateSession({
        decoded: jwt.decode(session.refreshToken),
        refreshToken: session.refreshToken,
        ipAddress: '127.0.0.1'
      }),
      { status: 401 }
    );
    for (const what of ['open invitations', 'enrolment keys', 'console sessions'])
      assert.match(said, new RegExp(`${what} ended[^\\n]*\\n-+\\n +[1-9]`), said);

    assert.strictEqual(await enrol(BOOTSTRAP), true, 'the key of the configuration goes on');
    assert.deepStrictEqual(await devices(), devicesBefore, 'devices go on');
    const kept = (await pool.query('SELECT used_at, revoked_at FROM invitations WHERE used_at IS NOT NULL')).rows;
    assert.deepStrictEqual([kept.length, kept[0].revoked_at], [1, null], 'one that was used stays used');

    // New ones work.
    const again = await signIn();
    assert.strictEqual((await accept(secretOf(await invite(again)), 'after-the-restore')).status, 201);
    assert.strictEqual(await enrol((await key()).secret), true);
  });
});
