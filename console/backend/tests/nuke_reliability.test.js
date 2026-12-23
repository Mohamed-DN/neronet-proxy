const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { setupTestDatabase } = require('./helpers/db');
const { settleAuditWrites } = require('../utils/audit');
const NukeEngine = require('../modules/nuke/NukeEngine');
const AclEngine = require('../services/AclEngine');
const EnrollmentService = require('../services/EnrollmentService');
const { checkInReminder } = require('../scripts/unlock-administrator');

// ARCH-REVIEW, finding 5: the dead man's switch check-in swallowed a failed database
// write, answered success and updated its in-memory copy, so the user was told the
// countdown was reset while the stored deadline -- the one the sweep reads -- ran
// out. The sweep swallowed its own errors, and nothing stopped two runs from acting
// on the same expired switch.

describe("The dead man's switch fails loudly and destroys once", () => {
  let dbHelper;
  let pool;

  async function addUserWithSwitch(id, { expired }) {
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role) VALUES ($1, $1, $2, 'hash', 'user')`,
      [id, `${id}@dms.test`]
    );
    await pool.query(
      `INSERT INTO dead_man_switch (id, user_id, switch_tier, passphrase_hash, heartbeat_interval_seconds, next_deadline_at)
       VALUES ($1, $2, 'personal_user', 'x', 3600, NOW() + ($3 || ' seconds')::interval)`,
      [`dms-${id}`, id, expired ? '-60' : '3600']
    );
  }

  const deadline = async (id) =>
    (await pool.query('SELECT next_deadline_at FROM dead_man_switch WHERE user_id = $1', [id])).rows[0]
      .next_deadline_at;

  before(async () => {
    dbHelper = await setupTestDatabase();
    pool = dbHelper.pool;
  });

  after(async () => {
    if (dbHelper) await dbHelper.cleanup();
  });

  it('does not report a check-in the database did not record', async () => {
    await addUserWithSwitch('usr-dms-hb', { expired: false });
    const before = await deadline('usr-dms-hb');

    const realQuery = pool.query.bind(pool);
    pool.query = (text, ...rest) => {
      if (typeof text === 'string' && /^UPDATE dead_man_switch SET last_heartbeat_at/.test(text.trim())) {
        return Promise.reject(new Error('connection lost'));
      }
      return realQuery(text, ...rest);
    };
    try {
      await assert.rejects(() => NukeEngine.heartbeatPersonalDMS('usr-dms-hb'), /connection lost/);
    } finally {
      pool.query = realQuery;
    }
    assert.strictEqual((await deadline('usr-dms-hb')).getTime(), before.getTime());

    const ok = await NukeEngine.heartbeatPersonalDMS('usr-dms-hb');
    assert.strictEqual(ok.success, true);
    assert.ok((await deadline('usr-dms-hb')).getTime() > before.getTime());
  });

  it('destroys an expired account once when two sweeps overlap', async () => {
    await addUserWithSwitch('usr-dms-race', { expired: true });

    await Promise.all([NukeEngine.checkExpiredDeadManSwitches(), NukeEngine.checkExpiredDeadManSwitches()]);
    await settleAuditWrites();

    const gone = await pool.query("SELECT 1 FROM users WHERE id = 'usr-dms-race'");
    assert.strictEqual(gone.rows.length, 0);
    const events = await pool.query(
      "SELECT count(*)::int AS n FROM audit_events WHERE event_type = 'NUKE_USER_INSTANT' AND target_id = 'user:usr-dms-race'"
    );
    assert.strictEqual(events.rows[0].n, 1, 'the destruction ran more than once');
  });

  it('leaves alone a timer that is taken back while the account is being deleted', async () => {
    const past = "NOW() - INTERVAL '1 minute'";
    await addUserWithSwitch('usr-dms-back', { expired: true });
    await addUserWithSwitch('usr-sched-back', { expired: false });
    await pool.query(`UPDATE users SET scheduled_deletion_at = ${past} WHERE id = 'usr-sched-back'`);

    // The sweep has read both as due and waits for the lock of the deletion when their owners change their mind.
    const holder = await pool.connect();
    let sweep;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock($1)', [EnrollmentService.LIFECYCLE_LOCK_ID]);
      sweep = NukeEngine.checkExpiredDeadManSwitches();
      await new Promise((done) => setTimeout(done, 300));
      await NukeEngine.heartbeatPersonalDMS('usr-dms-back');
      await holder.query('COMMIT');
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock($1)', [EnrollmentService.LIFECYCLE_LOCK_ID]);
      await new Promise((done) => setTimeout(done, 300));
      await NukeEngine.cancelScheduledUserDestruction('usr-sched-back');
      await holder.query('COMMIT');
    } finally {
      holder.release(true);
    }
    await sweep;

    const left = await pool.query(
      "SELECT id, scheduled_deletion_at FROM users WHERE id IN ('usr-dms-back', 'usr-sched-back') ORDER BY id"
    );
    assert.deepStrictEqual(left.rows, [
      { id: 'usr-dms-back', scheduled_deletion_at: null },
      { id: 'usr-sched-back', scheduled_deletion_at: null }
    ]);
  });

  it('does not say that a timer is set or taken back when the database did not record it', async () => {
    await addUserWithSwitch('usr-dms-db', { expired: false });
    const inAnHour = new Date(Date.now() + 3600_000).toISOString();
    const setting = { passphrase: 'a-phrase', heartbeat_interval_seconds: 3600 };
    const realQuery = pool.query.bind(pool);
    pool.query = (text, ...rest) =>
      /^\s*(UPDATE users SET scheduled|INSERT INTO dead_man)/.test(text)
        ? Promise.reject(new Error('connection lost'))
        : realQuery(text, ...rest);
    try {
      await assert.rejects(() => NukeEngine.scheduleUserDestruction('usr-dms-db', inAnHour), /connection lost/);
      await assert.rejects(() => NukeEngine.cancelScheduledUserDestruction('usr-dms-db'), /connection lost/);
      await assert.rejects(() => NukeEngine.setupPersonalDMS('usr-dms-db', setting), /connection lost/);
    } finally {
      pool.query = realQuery;
    }
    await assert.rejects(() => NukeEngine.setupOwnerDMS('usr-nobody', setting), /foreign key/);
    assert.strictEqual((await NukeEngine.getOwnerDMSStatus()).configured, false);
    await assert.rejects(() => NukeEngine.heartbeatOwnerDMS('usr-dms-db', 'a-phrase'), /not active/);
  });

  it('has one switch for the platform, the one that was set last', async () => {
    await addUserWithSwitch('usr-root-1', { expired: false });
    await addUserWithSwitch('usr-root-2', { expired: false });
    assert.strictEqual(await checkInReminder(), null);
    await NukeEngine.setupOwnerDMS('usr-root-1', { passphrase: 'first-phrase', heartbeat_interval_seconds: 3600 });
    await NukeEngine.setupOwnerDMS('usr-root-2', { passphrase: 'second-phrase', heartbeat_interval_seconds: 7200 });

    const { rows } = await pool.query(
      "SELECT user_id, heartbeat_interval_seconds::int AS every FROM dead_man_switch WHERE switch_tier = 'owner_global'"
    );
    assert.deepStrictEqual(rows, [{ user_id: 'usr-root-2', every: 7200 }]);
    await assert.rejects(() => NukeEngine.heartbeatOwnerDMS('usr-root-1', 'first-phrase'), /Invalid owner passphrase/);
    assert.strictEqual((await NukeEngine.heartbeatOwnerDMS('usr-root-1', 'second-phrase')).success, true);
    assert.match(await checkInReminder(), /check in to it now/);

    // Another process, or a restore, took it away: this one does not go on reporting it.
    await pool.query("DELETE FROM dead_man_switch WHERE switch_tier = 'owner_global'");
    assert.strictEqual((await NukeEngine.getOwnerDMSStatus()).configured, false);
    await assert.rejects(() => NukeEngine.heartbeatOwnerDMS('usr-root-2', 'second-phrase'), /not active/);
  });

  it('keeps the account and retries when the destruction fails', async () => {
    await addUserWithSwitch('usr-dms-retry', { expired: true });

    const real = AclEngine.bumpEpoch;
    AclEngine.bumpEpoch = async () => {
      throw new Error('revocation unavailable');
    };
    try {
      await NukeEngine.checkExpiredDeadManSwitches();
    } finally {
      AclEngine.bumpEpoch = real;
    }

    assert.strictEqual((await pool.query("SELECT 1 FROM users WHERE id = 'usr-dms-retry'")).rows.length, 1);
    const status = (await pool.query("SELECT status FROM dead_man_switch WHERE user_id = 'usr-dms-retry'")).rows[0]
      .status;
    assert.strictEqual(status, 'active', 'the claim must be released so the next tick retries');

    await NukeEngine.checkExpiredDeadManSwitches();
    assert.strictEqual((await pool.query("SELECT 1 FROM users WHERE id = 'usr-dms-retry'")).rows.length, 0);
  });
});
