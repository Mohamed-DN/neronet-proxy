const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { createOrgFixture } = require('./helpers/orgFixture');
const { createApp } = require('../server');
const Keys = require('../services/PreAuthKeyService');
const audit = require('../utils/audit');

describe('What the operator sets for the whole server', () => {
  let db;
  let app;
  let fx;

  before(async () => {
    db = await setupTestDatabase();
    app = createApp();
    fx = await createOrgFixture(db.pool, app);
  });

  after(async () => {
    if (db) await db.cleanup();
  });

  const works = async (secret) => (await Keys.validateAndConsumePreAuthKey(secret, 'CLIENT_ORIGIN')).ok;
  const adminId = async () =>
    (await db.pool.query("SELECT id FROM users WHERE role = 'super-admin' ORDER BY id LIMIT 1")).rows[0].id;

  it('shows the metrics to a platform administrator and to nobody else who is signed in', async () => {
    const as = (who) => request(app).get('/metrics').set('Authorization', `Bearer ${fx.tokens[who]}`);
    assert.strictEqual((await as('superAdmin')).status, 200);
    for (const who of ['ownerA', 'adminA', 'memberA']) assert.strictEqual((await as(who)).status, 403, who);
  });

  it('replaces the bootstrap key when the setting changes, and ends it when the setting goes', async () => {
    const admin = await adminId();
    await Keys.ensureBootstrapKey('bootstrap-first-value', admin);
    assert.strictEqual(await works('bootstrap-first-value'), true);

    await Keys.ensureBootstrapKey('bootstrap-second-value', admin);
    assert.strictEqual(await works('bootstrap-first-value'), false);
    assert.strictEqual(await works('bootstrap-second-value'), true);

    await Keys.retireBootstrapKey();
    assert.strictEqual(await works('bootstrap-second-value'), false);
    await Keys.ensureBootstrapKey('bootstrap-second-value', admin);
    assert.strictEqual(await works('bootstrap-second-value'), true);
  });

  it('does not bring back at a restart the bootstrap key an administrator revoked', async () => {
    const admin = await adminId();
    await Keys.ensureBootstrapKey('bootstrap-revoked-value', admin);
    await Keys.revokePreAuthKey('pak_bootstrap_admin', admin, true);
    await Keys.ensureBootstrapKey('bootstrap-revoked-value', admin);
    assert.strictEqual(await works('bootstrap-revoked-value'), false);
    await Keys.ensureBootstrapKey('bootstrap-fresh-value', admin);
    assert.strictEqual(await works('bootstrap-fresh-value'), true);
  });

  it('never puts the demo accounts into a production database', () => {
    const run = spawnSync(
      process.execPath,
      [
        '-e',
        `const never = { query() { console.log('TOUCHED'); throw new Error('touched'); } };
         require('./db/seed').seedDatabase(never).then(() => process.exit(3), (e) => { console.log(e.message); });`
      ],
      {
        cwd: path.join(__dirname, '..'),
        env: { ...process.env, NODE_ENV: 'production', SOVEREIGN_ADMIN_PASS: 'only-for-this-test-7f3a' },
        encoding: 'utf8'
      }
    );
    assert.match(run.stdout, /development databases only/);
    assert.ok(!run.stdout.includes('TOUCHED'));
  });

  it('writes what was done to the audit trail before stopping', async () => {
    audit.logAuditEvent({ eventType: 'STOP_TEST', message: 'done just before the stop' });
    assert.strictEqual(await audit.finishAuditWrites(), true);
    const rows = await db.pool.query("SELECT count(*)::int AS n FROM audit_events WHERE event_type = 'STOP_TEST'");
    assert.strictEqual(rows.rows[0].n, 1);
  });
});
