// M2: pre-auth keys are enrolment credentials for the whole organisation. Only
// owner/admin/network_admin (and the platform super-admin) may mint, list or revoke them,
// and a reusable key honours max_uses like a single-use one honours its single use.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { createOrgFixture } = require('./helpers/orgFixture');
const { createApp } = require('../server');
const PreAuthKeyService = require('../services/PreAuthKeyService');
const { nodeKey, register } = require('./helpers/nodeEnrolment');

describe('M2: pre-auth key roles and max_uses', () => {
  let dbHelper;
  let pool;
  let app;
  let fx;
  const auth = (name) => ({ Authorization: `Bearer ${fx.tokens[name]}` });

  before(async () => {
    dbHelper = await setupTestDatabase();
    pool = dbHelper.pool;
    app = createApp();
    fx = await createOrgFixture(pool);
  });

  after(async () => {
    if (dbHelper) await dbHelper.cleanup();
  });

  it('refuses a plain member every operation on pre-auth keys', async () => {
    const created = await request(app).post('/api/preauth-keys').set(auth('memberA')).send({ is_reusable: true });
    assert.strictEqual(created.status, 403);
    assert.strictEqual((await request(app).get('/api/preauth-keys').set(auth('memberA'))).status, 403);

    const adminKey = await PreAuthKeyService.createPreAuthKey({ ownerId: fx.ids.adminA, organizationId: fx.orgs.A });
    const revoke = await request(app).delete(`/api/preauth-keys/${adminKey.id}`).set(auth('memberA'));
    assert.strictEqual(revoke.status, 403);
    const row = await pool.query('SELECT revoked_at FROM preauth_keys WHERE id = $1', [adminKey.id]);
    assert.strictEqual(row.rows[0].revoked_at, null, 'the admin key was revoked by a member');
  });

  it('lets owner, admin, network_admin and super-admin mint, list and revoke', async () => {
    for (const who of ['ownerA', 'adminA', 'netAdminA', 'superAdmin']) {
      const created = await request(app).post('/api/preauth-keys').set(auth(who)).send({});
      assert.strictEqual(created.status, 201, who);
      assert.strictEqual((await request(app).get('/api/preauth-keys').set(auth(who))).status, 200, who);
      assert.strictEqual(
        (await request(app).delete(`/api/preauth-keys/${created.body.id}`).set(auth(who))).status,
        200
      );
    }
  });

  it('refuses a reusable key once max_uses is reached', async () => {
    const key = await PreAuthKeyService.createPreAuthKey({
      ownerId: fx.ids.adminA,
      organizationId: fx.orgs.A,
      isReusable: true,
      maxUses: 2
    });
    assert.strictEqual((await PreAuthKeyService.validateAndConsumePreAuthKey(key.secret)).ok, true);
    assert.strictEqual((await PreAuthKeyService.validateAndConsumePreAuthKey(key.secret)).ok, true);
    const third = await PreAuthKeyService.validateAndConsumePreAuthKey(key.secret);
    assert.strictEqual(third.ok, false);
    assert.strictEqual(third.status, 401);
    const row = await pool.query('SELECT used_count FROM preauth_keys WHERE id = $1', [key.id]);
    assert.strictEqual(row.rows[0].used_count, 2);
  });

  it('keeps a reusable key without max_uses usable', async () => {
    const key = await PreAuthKeyService.createPreAuthKey({
      ownerId: fx.ids.adminA,
      organizationId: fx.orgs.A,
      isReusable: true
    });
    for (let i = 0; i < 4; i++) {
      assert.strictEqual((await PreAuthKeyService.validateAndConsumePreAuthKey(key.secret)).ok, true);
    }
  });

  it('takes no new device with a key of somebody the shared sign-in refuses, and keeps the enrolled ones', async () => {
    await pool.query(
      `INSERT INTO organization_oidc_configs (id, organization_id, issuer_url, client_id, client_secret, enabled, strict,
         signing_keys, redirect_uri)
       VALUES ('oidc-pak', $1, 'https://id.example', 'n', 'x', TRUE, TRUE, '[]', 'https://nn.example/oidc/callback')`,
      [fx.orgs.A]
    );
    const make = (isReusable) =>
      PreAuthKeyService.createPreAuthKey({ ownerId: fx.ids.memberA, organizationId: fx.orgs.A, isReusable });
    const join = (publicKey, key) =>
      register(app, {
        public_key_hex: publicKey,
        role: 'CLIENT_ORIGIN',
        endpoints: [],
        ...(key && { preauth_key: key.secret })
      });
    const single = await make(false);
    const reusable = await make(true);
    const later = await make(false);
    const spentOne = nodeKey();
    const reusing = nodeKey();
    assert.strictEqual((await join(spentOne, single)).status, 200);
    assert.strictEqual((await join(reusing, reusable)).status, 200);

    await pool.query(
      `UPDATE users SET oidc_idp_id = 'oidc-pak', oidc_sub = 'member', provider_refused_at = NOW() WHERE id = $1`,
      [fx.ids.memberA]
    );
    const unknown = nodeKey();
    for (const key of [reusable, later]) {
      const res = await join(unknown, key);
      assert.strictEqual(res.status, 403, JSON.stringify(res.body));
    }
    const used = await pool.query('SELECT used_count FROM preauth_keys WHERE id = $1', [later.id]);
    assert.strictEqual(used.rows[0].used_count, 0, 'the key is not spent by a refusal');

    for (const [publicKey, key] of [[spentOne], [spentOne, single], [reusing], [reusing, reusable]]) {
      const again = await join(publicKey, key);
      assert.strictEqual(again.status, 200, JSON.stringify(again.body));
    }

    // Nor does such a key, approved in advance, let a held device in.
    const held = `public_key = $1`;
    await pool.query(`UPDATE nodes SET admission_hold = 'pending_approval' WHERE ${held}`, [reusing]);
    const approved = await PreAuthKeyService.createPreAuthKey({
      ownerId: fx.ids.memberA,
      organizationId: fx.orgs.A,
      preApproved: true
    });
    assert.strictEqual((await join(reusing, approved)).status, 200);
    const hold = async () =>
      (await pool.query(`SELECT admission_hold FROM nodes WHERE ${held}`, [reusing])).rows[0].admission_hold;
    assert.strictEqual(await hold(), 'pending_approval');

    await pool.query("UPDATE memberships SET role = 'owner' WHERE user_id = $1", [fx.ids.memberA]);
    const asOwner = await join(unknown, later);
    assert.strictEqual(asOwner.status, 200, JSON.stringify(asOwner.body));
  });
});
