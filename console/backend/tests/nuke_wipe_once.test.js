// The emergency erasure asked for twice erases once: the second request finds that it has run.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const config = require('../config/env');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { setupTestDatabase } = require('./helpers/db');
const { createApp } = require('../server');
const NukeEngine = require('../modules/nuke/NukeEngine');
const { settleAuditWrites } = require('../utils/audit');

describe('The emergency erasure, asked for twice', () => {
  let dbHelper;
  let pool;
  let app;
  let admin;
  let adminId;

  before(async () => {
    dbHelper = await setupTestDatabase();
    pool = dbHelper.pool;
    app = createApp();
    adminId = (await pool.query("SELECT id FROM users WHERE username = 'admin'")).rows[0].id;
    admin = await issueConsoleTestToken(
      { id: adminId, username: 'admin', role: 'super-admin' },
      { expiresIn: config.JWT_EXPIRES_IN || '15m' }
    );
  });

  after(async () => {
    await settleAuditWrites();
    if (dbHelper) await dbHelper.cleanup();
  });

  const waiting = async () =>
    (
      await pool.query(
        `SELECT count(*)::int AS n FROM pg_locks
          WHERE locktype = 'advisory' AND NOT granted
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`
      )
    ).rows[0].n;

  it('runs it for one of two requests made at once, and not again afterwards', async () => {
    const send = () =>
      request(app)
        .post('/api/nuke/owner-dms/trigger')
        .set('Authorization', `Bearer ${admin}`)
        .send({ confirmation_phrase: 'DESTROY EVERYTHING PERMANENTLY', password: config.ADMIN_PASSWORD })
        .then((res) => res);

    // Both are through every check and wait for the platform's lock before either erases.
    const holder = await pool.connect();
    let both;
    try {
      await holder.query('SELECT pg_advisory_lock($1)', [1_060_001]);
      both = Promise.all([send(), send()]);
      for (let i = 0; (await waiting()) < 2; i++) {
        assert.ok(i < 500, 'both requests reach the lock');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      await holder.query('SELECT pg_advisory_unlock($1)', [1_060_001]);
      holder.release();
    }
    const statuses = (await both).map((res) => res.status).sort();
    assert.deepStrictEqual(statuses, [200, 409]);

    // What is set up anew after the erasure stays, whatever is left of the old request.
    await pool.query(
      "INSERT INTO users (id, username, email, password_hash, role) VALUES ('usr-new', 'new', 'new@example.com', 'x', 'super-admin')"
    );
    await assert.rejects(NukeEngine.executeOwnerGlobalCascadingWipe(adminId), { status: 409 });
    assert.strictEqual((await pool.query("SELECT 1 FROM users WHERE id = 'usr-new'")).rowCount, 1);
  });
});
