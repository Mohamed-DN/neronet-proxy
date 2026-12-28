// A person's own dead man's switch after an older program ran on the same database and this one runs again (ADR 0101).
// What the older one wrote is its own SQL, as it stands in the release before ADR 0101.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const bcrypt = require('bcryptjs');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { OWN_PASSWORD, OWN_PASSWORD_HASH } = require('./helpers/longStanding');
const { settleAuditWrites } = require('../utils/audit');
const { closeValkey } = require('../db/valkey');
const { createApp } = require('../server');
const NukeEngine = require('../modules/nuke/NukeEngine');
const { SHARED, countsFor, mark } = require('../services/PersonalSwitch');

const DURESS = 'duress-Word-1';
const NEW_PASSWORD = 'made-on-the-older-one-1';
const DAY = 86_400;

describe("A dead man's switch and an older program", () => {
  let db;
  let app;
  let n = 0;
  const query = (sql, params) => db.pool.query(sql, params);

  const signIn = async (id, password = OWN_PASSWORD) => {
    const res = await request(app).post('/api/auth/login').send({ username: id, password });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.token;
  };
  const row = async (id) => (await query('SELECT * FROM dead_man_switch WHERE user_id = $1', [id])).rows[0];
  const isThere = async (id) => (await query('SELECT 1 FROM users WHERE id = $1', [id])).rowCount === 1;
  const sweep = () => NukeEngine.checkExpiredDeadManSwitches();

  /** Somebody whose switch has two dates: a day is left of the one that acts, ten of the one that is shown. */
  async function forced() {
    const id = `op-${++n}`;
    await query(
      `INSERT INTO users (id, username, email, password_hash, password_hash_stealth_wipe, role, organization_id)
       VALUES ($1::text, $1::text, $1::text || '@example.test', $2, $3, 'user', 'org-default')`,
      [id, OWN_PASSWORD_HASH, bcrypt.hashSync(DURESS, 4)]
    );
    await query(
      "INSERT INTO memberships (id, user_id, organization_id, role) VALUES ('mem-' || $1::text, $1::text, 'org-default', 'member')",
      [id]
    );
    const res = await request(app)
      .post('/api/nuke/personal-dms/setup')
      .set('Authorization', `Bearer ${await signIn(id)}`)
      .send({ current_password: OWN_PASSWORD, heartbeat_interval_seconds: 10 * DAY });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    await sweep();
    await query("UPDATE dead_man_switch SET next_deadline_at = NOW() + INTERVAL '1 day' WHERE user_id = $1", [id]);
    await signIn(id, DURESS);
    await sweep();
    const { counted_deadline_at: counted, next_deadline_at: shown } = await row(id);
    assert.ok(counted < shown, 'two dates to begin with');
    return id;
  }

  const older = {
    sweep: () =>
      query(
        `UPDATE dead_man_switch
        SET next_deadline_at = CASE WHEN NOW() - updated_at BETWEEN INTERVAL '-5 minutes' AND INTERVAL '5 minutes'
              THEN next_deadline_at
              ELSE LEAST(next_deadline_at + (NOW() - updated_at), NOW() + heartbeat_interval_seconds * INTERVAL '1 second') END,
            updated_at = NOW()
      WHERE status = 'active'`
      ),
    checkIn: (id) =>
      query(
        `UPDATE dead_man_switch SET last_heartbeat_at = NOW(), next_deadline_at = NOW() + heartbeat_interval_seconds * INTERVAL '1 second' WHERE user_id = $1 AND switch_tier = 'personal_user' AND status = 'active' RETURNING last_heartbeat_at`,
        [id]
      ),
    password: (id) =>
      query('UPDATE users SET password_hash = $2, updated_at = NOW() WHERE id = $1', [
        id,
        bcrypt.hashSync(NEW_PASSWORD, 4)
      ])
  };
  /** The date that acts is over, the one that is shown is not. */
  const twoDaysOn = (id) =>
    query(
      `UPDATE dead_man_switch SET counted_deadline_at = counted_deadline_at - INTERVAL '2 days',
              next_deadline_at = next_deadline_at - INTERVAL '2 days' WHERE user_id = $1`,
      [id]
    );

  before(async () => {
    db = await setupTestDatabase();
    app = createApp();
  });

  after(async () => {
    await settleAuditWrites();
    closeValkey();
    if (db) await db.cleanup();
  });

  it('acts on its own date while no older one ran', async () => {
    const id = await forced();
    await twoDaysOn(id);
    await sweep();
    assert.equal(await isThere(id), false);
  });

  it('forgets that date when an older one looked after the switch, which knew only the other', async () => {
    const id = await forced();
    await older.sweep();
    await twoDaysOn(id);
    await sweep();
    assert.equal(await isThere(id), true);
  });

  it('forgets it too when the person checked in there before that look', async () => {
    const id = await forced();
    await older.checkIn(id);
    await twoDaysOn(id);
    await sweep();
    assert.equal(await isThere(id), true);
  });

  it('makes nothing of that date once it is void, also after hours away', async () => {
    const id = await forced();
    await older.sweep();
    await query("UPDATE dead_man_switch SET updated_at = NOW() - INTERVAL '1 hour' WHERE user_id = $1", [id]);
    const shown = (await row(id)).next_deadline_at;
    await sweep();
    const after = await row(id);
    assert.equal(after.counted_deadline_at, null);
    assert.ok(after.next_deadline_at >= shown);
    assert.ok(after.kept, 'and the next one holds again');
    await signIn(id, DURESS);
    assert.deepStrictEqual((await row(id)).counted_deadline_at, after.next_deadline_at);
  });

  it('keeps that date through everything this one writes', async () => {
    const id = await forced();
    const first = (await row(id)).counted_deadline_at;
    const token = await signIn(id, DURESS);
    const say = (path, body) =>
      request(app).post(`/api/nuke/personal-dms/${path}`).set('Authorization', `Bearer ${token}`).send(body);
    const writers = {
      'the sweep': sweep,
      'a sign-in': () => signIn(id, DURESS),
      'the button': () => say('heartbeat'),
      'setting it again': () => say('setup', { current_password: DURESS, heartbeat_interval_seconds: 10 * DAY })
    };
    for (const [name, write] of Object.entries(writers)) {
      await write();
      const now = await row(id);
      assert.deepStrictEqual(now.counted_deadline_at, first, name);
      assert.deepStrictEqual(now.kept, [now.updated_at, now.last_heartbeat_at], name);
    }
    // Hours away move it as far as the one that is shown.
    await query(
      `UPDATE dead_man_switch SET updated_at = NOW() - INTERVAL '3 hours',
              kept = ARRAY[NOW() - INTERVAL '3 hours', last_heartbeat_at] WHERE user_id = $1`,
      [id]
    );
    await sweep();
    const moved = (await row(id)).counted_deadline_at - first;
    assert.ok(Math.abs(moved - 3 * 3_600_000) < 60_000, `${moved}`);
    // What opens a blocked account gives both their whole time.
    await query("UPDATE users SET status = 'suspended' WHERE id = $1", [id]);
    await query("UPDATE users SET status = 'active' WHERE id = $1", [id]);
    assert.equal((await row(id)).counted_deadline_at, null);
  });

  it('answers the same with a void date', async () => {
    const id = await forced();
    const token = await signIn(id, DURESS);
    const answers = async () => {
      const said = [];
      for (const url of ['/api/nuke/personal-dms/status', '/api/nuke/state', '/api/auth/me', '/api/alerts']) {
        const res = await request(app).get(url).set('Authorization', `Bearer ${token}`);
        said.push([res.status, res.body]);
      }
      return JSON.stringify(said).replace(/"(timestamp|seconds_remaining)":("[^"]*"|[\d.]+)/g, '$1');
    };
    const holds = await answers();
    await query("UPDATE dead_man_switch SET updated_at = NOW() + INTERVAL '1 second' WHERE user_id = $1", [id]);
    assert.equal(await answers(), holds);
    await settleAuditWrites();
    const lines = async () => Number((await query('SELECT count(*) AS n FROM audit_events')).rows[0].n);
    const before = await lines();
    await sweep();
    await settleAuditWrites();
    assert.equal(await lines(), before);
    assert.equal(await answers(), holds);
  });

  describe('a password made with one that does not count', () => {
    /** Signs in with a day left, and says whether that gave the whole time again. */
    async function counts(id, password) {
      await sweep();
      await query(
        `UPDATE dead_man_switch SET next_deadline_at = NOW() + INTERVAL '1 day', counted_deadline_at = NULL
          WHERE user_id = $1`,
        [id]
      );
      await signIn(id, password);
      const { counted_deadline_at: counted, next_deadline_at: shown } = await row(id);
      return (counted ?? shown) - Date.now() > 9 * DAY * 1000;
    }
    async function made() {
      const id = await forced();
      const res = await request(app)
        .put(`/api/users/${id}`)
        .set('Authorization', `Bearer ${await signIn(id, DURESS)}`)
        .send({ password: 'made-by-force-1', current_password: DURESS });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return id;
    }

    it('does not count after an older program either', async () => {
      const id = await made();
      await older.sweep();
      assert.equal(await counts(id, 'made-by-force-1'), false);
    });

    it('gives way to one that was made there', async () => {
      const id = await made();
      await older.password(id);
      await older.sweep();
      assert.equal(await counts(id, NEW_PASSWORD), true);
    });
  });

  it('counts a shared sign-in that was connected there, also to the same account', async () => {
    const id = await forced();
    const user = async () => (await query('SELECT * FROM users WHERE id = $1', [id])).rows[0];
    const connect = () => query("UPDATE users SET oidc_sub = 'somebody', oidc_linked_at = NOW() WHERE id = $1", [id]);
    await connect();
    await mark(db.pool, id, [[SHARED, false]]);
    assert.equal(countsFor(await user(), SHARED), false);
    await connect();
    assert.equal(countsFor(await user(), SHARED), true);
  });
});
