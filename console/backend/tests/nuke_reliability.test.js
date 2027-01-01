const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { setupTestDatabase } = require('./helpers/db');
const { NAMESPACE, initValkey, closeValkey, blacklistToken, isTokenBlacklisted } = require('../db/valkey');
const { settleAuditWrites } = require('../utils/audit');
const NukeEngine = require('../modules/nuke/NukeEngine');
const AccountRemoval = require('../services/AccountRemoval');
const nukeModule = require('../modules/nuke');
const AclEngine = require('../services/AclEngine');
const EnrollmentService = require('../services/EnrollmentService');
const { checkInReminder } = require('../scripts/unlock-administrator');

// ARCH-REVIEW, finding 5: the dead man's switch check-in swallowed a failed database
// write, answered success and updated its in-memory copy, so the user was told the
// countdown was reset while the stored deadline -- the one the sweep reads -- ran
// out. The sweep swallowed its own errors, and nothing stopped two runs from acting
// on the same expired switch.

const SETTLE = path.join(__dirname, '../../../docker/backup/settle-db.sql');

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
    closeValkey();
    if (dbHelper) await dbHelper.cleanup();
  });

  /** A year passes for the database right after the round has given the time back. */
  async function clockSteps() {
    const realQuery = pool.query.bind(pool);
    pool.query = async (text, ...rest) => {
      const result = await realQuery(text, ...rest);
      if (/THEN next_deadline_at/.test(text)) {
        await realQuery(
          `UPDATE dead_man_switch SET updated_at = updated_at - INTERVAL '1 year',
                  next_deadline_at = next_deadline_at - INTERVAL '1 year'`
        );
      }
      return result;
    };
    return () => {
      pool.query = realQuery;
    };
  }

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

  it('does not run for somebody who is kept out, and gives them their time when they are let in', async () => {
    const id = 'usr-kept-out';
    await addUserWithSwitch(id, { expired: true });
    await pool.query(
      "UPDATE users SET status = 'suspended', scheduled_deletion_at = NOW() - INTERVAL '1 minute' WHERE id = $1",
      [id]
    );
    await NukeEngine.checkExpiredDeadManSwitches();
    const row = async () =>
      (await pool.query('SELECT status, scheduled_deletion_at FROM users WHERE id = $1', [id])).rows[0];
    assert.strictEqual((await row())?.status, 'suspended', 'nobody could check in');

    // One that is blocked after the sweep has read it as due.
    await addUserWithSwitch('usr-blocked-late', { expired: true });
    const holder = await pool.connect();
    let sweep;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock($1)', [EnrollmentService.LIFECYCLE_LOCK_ID]);
      sweep = NukeEngine.checkExpiredDeadManSwitches();
      await new Promise((done) => setTimeout(done, 300));
      await holder.query("UPDATE users SET status = 'suspended' WHERE id = 'usr-blocked-late'");
      await holder.query('COMMIT');
    } finally {
      holder.release(true);
    }
    await sweep;
    assert.strictEqual((await pool.query("SELECT 1 FROM users WHERE id = 'usr-blocked-late'")).rowCount, 1);

    await pool.query("UPDATE users SET status = 'active' WHERE id = $1", [id]);
    assert.ok((await deadline(id)) - Date.now() > 3500 * 1000, 'the interval starts anew');
    assert.ok(
      (await row()).scheduled_deletion_at - Date.now() > 6 * 86400 * 1000,
      'and there is a week to take it back'
    );
    await NukeEngine.checkExpiredDeadManSwitches();
    assert.strictEqual((await row())?.status, 'active');
  });

  it('does not say that a timer is set or taken back when the database did not record it', async () => {
    await addUserWithSwitch('usr-dms-db', { expired: false });
    const inAnHour = new Date(Date.now() + 3600_000).toISOString();
    const setting = { passphrase: 'a-phrase', heartbeat_interval_seconds: 7 * 86_400 };
    const realQuery = pool.query.bind(pool);
    pool.query = (text, ...rest) =>
      /^\s*(UPDATE users u SET scheduled|INSERT INTO dead_man)/.test(text)
        ? Promise.reject(new Error('connection lost'))
        : realQuery(text, ...rest);
    try {
      await assert.rejects(() => NukeEngine.scheduleUserDestruction('usr-dms-db', inAnHour), /connection lost/);
      await assert.rejects(() => NukeEngine.cancelScheduledUserDestruction('usr-dms-db'), /connection lost/);
      await assert.rejects(() => NukeEngine.setupPersonalDMS('usr-dms-db', setting), /connection lost/);
    } finally {
      pool.query = realQuery;
    }
    await assert.rejects(() => NukeEngine.setupOwnerDMS('usr-nobody', setting), /no longer exists/);
    assert.strictEqual((await NukeEngine.getOwnerDMSStatus()).configured, false);
    await assert.rejects(() => NukeEngine.heartbeatOwnerDMS('usr-dms-db', 'a-phrase'), /not active/);
  });

  it('has one switch for the platform, the one that was set last', async () => {
    await addUserWithSwitch('usr-root-1', { expired: false });
    await addUserWithSwitch('usr-root-2', { expired: false });
    assert.strictEqual(await checkInReminder(), null);
    await NukeEngine.setupOwnerDMS('usr-root-1', {
      passphrase: 'first-phrase',
      heartbeat_interval_seconds: 7 * 86_400
    });
    await NukeEngine.setupOwnerDMS('usr-root-2', {
      passphrase: 'second-phrase',
      heartbeat_interval_seconds: 14 * 86_400
    });

    const { rows } = await pool.query(
      "SELECT user_id, heartbeat_interval_seconds::int AS every FROM dead_man_switch WHERE switch_tier = 'owner_global'"
    );
    assert.deepStrictEqual(rows, [{ user_id: 'usr-root-2', every: 14 * 86_400 }]);
    await assert.rejects(() => NukeEngine.heartbeatOwnerDMS('usr-root-1', 'first-phrase'), /Invalid owner passphrase/);
    assert.strictEqual((await NukeEngine.heartbeatOwnerDMS('usr-root-1', 'second-phrase')).success, true);
    assert.match(await checkInReminder(), /check in to it now/);

    // Everybody who runs the platform can see whose it is, and the trail says what it replaced.
    const status = await NukeEngine.getOwnerDMSStatus();
    assert.deepStrictEqual([status.set_by, status.seconds_remaining > 172_700], ['usr-root-2', true]);
    const trail = await pool.query(
      "SELECT actor_username, message FROM audit_events WHERE event_type = 'NUKE_SWITCH_SET' ORDER BY sequence_num"
    );
    assert.deepStrictEqual(
      trail.rows.map((row) => [row.actor_username, /replaces the one usr-root-1 had set/.test(row.message)]),
      [
        ['usr-root-1', false],
        ['usr-root-2', true]
      ]
    );

    // Two administrators at once: the last one wins, and neither gets an error.
    await Promise.all(
      ['usr-root-1', 'usr-root-2'].map((id) =>
        NukeEngine.setupOwnerDMS(id, { passphrase: `of-${id}`, heartbeat_interval_seconds: 7 * 86_400 })
      )
    );
    const winner = (await NukeEngine.getOwnerDMSStatus()).set_by;
    assert.strictEqual((await NukeEngine.heartbeatOwnerDMS(winner, `of-${winner}`)).success, true);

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

  it('refuses an interval that cannot be meant', async () => {
    await addUserWithSwitch('usr-dms-limits', { expired: false });
    const personal = (seconds) =>
      NukeEngine.setupPersonalDMS('usr-dms-limits', { passphrase: 'a-phrase', heartbeat_interval_seconds: seconds });
    const platform = (seconds) =>
      NukeEngine.setupOwnerDMS('usr-dms-limits', { passphrase: 'a-phrase', heartbeat_interval_seconds: seconds });
    for (const seconds of [0, -1, 0.5, 1e15, 'soon', null]) {
      await assert.rejects(() => personal(seconds), { status: 400 }, `personal ${seconds}`);
      await assert.rejects(() => platform(seconds), { status: 400 }, `platform ${seconds}`);
    }
    await assert.rejects(() => platform(6 * 86_400), { status: 400 });
    await assert.rejects(() => platform(400 * 86_400), { status: 400 });
  });

  it('says that a deletion cannot be taken back once the account is gone', async () => {
    const inAnHour = new Date(Date.now() + 3600_000).toISOString();
    await assert.rejects(() => NukeEngine.cancelScheduledUserDestruction('usr-gone'), { status: 409 });
    await assert.rejects(() => NukeEngine.scheduleUserDestruction('usr-gone', inAnHour), { status: 409 });
  });

  it('shows a switch that an earlier version left half way, and leaves it alone', async () => {
    await addUserWithSwitch('usr-dms-old', { expired: true });
    await addUserWithSwitch('usr-root-old', { expired: false });
    await pool.query("UPDATE dead_man_switch SET status = 'triggered' WHERE user_id = 'usr-dms-old'");
    await pool.query(
      `INSERT INTO dead_man_switch (id, user_id, switch_tier, passphrase_hash, heartbeat_interval_seconds, next_deadline_at, status, erase_started_at)
       VALUES ('dms-owner-master', 'usr-root-old', 'owner_global', 'x', 3600, NOW() - INTERVAL '30 days', 'triggered',
               NOW() - INTERVAL '90 days')`
    );
    await NukeEngine.checkExpiredDeadManSwitches();

    const left = await pool.query("SELECT 1 FROM users WHERE id IN ('usr-dms-old', 'usr-root-old')");
    assert.strictEqual(left.rowCount, 2, 'an update must not set an old switch going');
    const off = { configured: false, status: 'inactive', ran_out_without_effect: true };
    assert.deepStrictEqual(await NukeEngine.getPersonalDMSStatus('usr-dms-old'), off);
    assert.deepStrictEqual(await NukeEngine.getOwnerDMSStatus(), off);
  });

  it('gives the switches of a restored server their time again', async () => {
    const setting = { passphrase: 'a-phrase', heartbeat_interval_seconds: 14 * 86_400 };
    await addUserWithSwitch('usr-dms-away', { expired: true });
    await NukeEngine.setupOwnerDMS('usr-root-old', setting);
    await pool.query(
      "UPDATE dead_man_switch SET updated_at = NOW() - INTERVAL '1 year' WHERE user_id = 'usr-dms-away'"
    );
    const settle = (restored = 'yes') =>
      pool.query(`SET LOCAL neronet.restored = '${restored}'; ${fs.readFileSync(SETTLE, { encoding: 'utf8' })}`);
    // A server that was only off goes on with what it had begun: nobody takes that back from here.
    await pool.query(
      `UPDATE dead_man_switch SET next_deadline_at = NOW() - INTERVAL '1 hour', status = 'triggered', erase_started_at = NOW()
        WHERE switch_tier = 'owner_global'`
    );
    const said = (await settle('no')).flatMap((result) => result.rows.map((row) => row['still being erased']));
    assert.ok(
      said.some((line) => /the whole platform/.test(line)),
      String(said)
    );
    const { rows } = await pool.query("SELECT status FROM dead_man_switch WHERE switch_tier = 'owner_global'");
    assert.strictEqual(rows[0].status, 'triggered');
    // Overdue in the backup, or caught by it while everything was being erased.
    for (const change of ["status = 'active'", "status = 'triggered', erase_started_at = NOW()"]) {
      await pool.query(
        `UPDATE dead_man_switch SET next_deadline_at = NOW() - INTERVAL '1 year', ${change} WHERE switch_tier = 'owner_global'`
      );
      const shown = (await settle()).flatMap((result) => result.rows.map((row) => row['set by'] ?? null));
      assert.ok(shown.includes('usr-root-old') && !shown.includes('usr-dms-old'), String(shown));
      await NukeEngine.checkExpiredDeadManSwitches();
      const status = await NukeEngine.getOwnerDMSStatus();
      assert.deepStrictEqual([status.status, status.seconds_remaining > 172_700], ['active', true], change);
    }
    assert.ok((await NukeEngine.getPersonalDMSStatus('usr-dms-away')).seconds_remaining > 86_300);
    // An older backup knows nothing of the mark.
    await pool.query('ALTER TABLE dead_man_switch DROP COLUMN erase_started_at');
    await settle();
    await pool.query('ALTER TABLE dead_man_switch ADD COLUMN erase_started_at TIMESTAMPTZ');
  });

  it('gives back the time in which the server was off, and takes back what a wrong clock gave', async () => {
    await addUserWithSwitch('usr-dms-off', { expired: false });
    const left = async () => (await NukeEngine.getPersonalDMSStatus('usr-dms-off')).seconds_remaining;
    const about = async (seconds, when) => {
      await NukeEngine.checkExpiredDeadManSwitches({ dates: false });
      const is = await left();
      assert.ok(Math.abs(is - seconds) < 20, `${when}: ${is} instead of ${seconds}`);
    };
    // What the database looks like when it was last looked at `away` seconds ago, with `rest` left at that time.
    const stopped = (away, rest) =>
      pool.query(
        `UPDATE dead_man_switch SET updated_at = NOW() - $1::int * INTERVAL '1 second',
                next_deadline_at = NOW() + ($2::int - $1::int) * INTERVAL '1 second' WHERE user_id = 'usr-dms-off'`,
        [away, rest]
      );
    await stopped(86_400, 600);
    await about(600, 'off for a day');
    // A second look right after it changes nothing: a server that stops again and again does not put it off for ever.
    await about(600, 'looked at again');
    await stopped(120, 600);
    await about(480, 'started again within minutes');
    // The clock was a day ahead, and is put right.
    await stopped(-86_400, 600);
    await about(600, 'clock set back');
    await stopped(120, 60);
    await NukeEngine.checkExpiredDeadManSwitches({ dates: false });
    assert.strictEqual(
      (await pool.query("SELECT 1 FROM users WHERE id = 'usr-dms-off'")).rowCount,
      0,
      'it still runs out'
    );
  });

  it('erases nothing when the clock steps ahead between giving the time back and looking who is due', async () => {
    const back = await clockSteps();
    await addUserWithSwitch('usr-root-clock', { expired: false });
    await addUserWithSwitch('usr-dms-clock', { expired: false });
    await NukeEngine.setupOwnerDMS('usr-root-clock', {
      passphrase: 'a-phrase',
      heartbeat_interval_seconds: 7 * 86_400
    });
    try {
      await NukeEngine.checkExpiredDeadManSwitches();
    } finally {
      back();
    }
    const { rows } = await pool.query("SELECT id FROM users WHERE id LIKE 'usr-%-clock' ORDER BY id");
    assert.deepStrictEqual(
      rows.map((row) => row.id),
      ['usr-dms-clock', 'usr-root-clock']
    );
    assert.strictEqual((await NukeEngine.getOwnerDMSStatus()).status, 'active');
    // The next round takes the step into account.
    await NukeEngine.checkExpiredDeadManSwitches();
    assert.ok((await NukeEngine.getOwnerDMSStatus()).seconds_remaining > 6 * 86_400);
    await pool.query("DELETE FROM users WHERE id LIKE 'usr-%-clock'");
  });

  it('says that the switch of the platform is off when the account that set it goes', async () => {
    await addUserWithSwitch('usr-root-gone', { expired: false });
    await NukeEngine.setupOwnerDMS('usr-root-gone', { passphrase: 'a-phrase', heartbeat_interval_seconds: 7 * 86_400 });
    await AccountRemoval.deleteAccount('usr-root-gone', { id: 'usr-root-gone', username: 'usr-root-gone' });
    assert.strictEqual((await NukeEngine.getOwnerDMSStatus()).configured, false);
    const { rows } = await pool.query(
      "SELECT message FROM audit_events WHERE event_type = 'NUKE_SWITCH_OFF' ORDER BY sequence_num DESC LIMIT 1"
    );
    assert.match(rows[0]?.message, /the account of usr-root-gone, who had set it, was deleted/);
  });

  it('deletes no account by its date while the clock may be wrong', async () => {
    await addUserWithSwitch('usr-sched-clock', { expired: false });
    await pool.query("UPDATE users SET scheduled_deletion_at = NOW() - INTERVAL '1 day' WHERE id = 'usr-sched-clock'");
    let sweep;
    nukeModule.register({
      logger: { info() {}, error: (text) => assert.fail(text) },
      routes: { mount() {} },
      scheduler: { every: (_ms, run) => (sweep = run) }
    });
    const there = async () => (await pool.query("SELECT 1 FROM users WHERE id = 'usr-sched-clock'")).rowCount;
    await sweep();
    assert.strictEqual(await there(), 1, 'a minute after the start');
    await NukeEngine.checkExpiredDeadManSwitches();
    assert.strictEqual(await there(), 0);
  });

  // Last: it erases the database of these tests.
  it('erases the platform to the end, however often that is interrupted', async () => {
    const setting = { passphrase: 'a-phrase', heartbeat_interval_seconds: 7 * 86_400 };
    const platformSwitch = async () =>
      (await pool.query("SELECT status FROM dead_man_switch WHERE switch_tier = 'owner_global'")).rows[0]?.status;
    const people = async () => (await pool.query('SELECT id FROM users ORDER BY id')).rows.map((row) => row.id);
    await addUserWithSwitch('usr-root-end', { expired: false });
    await NukeEngine.setupOwnerDMS('usr-root-end', setting);
    await NukeEngine.checkExpiredDeadManSwitches();
    assert.strictEqual(await platformSwitch(), 'active');
    await pool.query(
      "UPDATE dead_man_switch SET next_deadline_at = NOW() - INTERVAL '1 second' WHERE switch_tier = 'owner_global'"
    );

    // The server stops right after it has claimed the switch.
    const realQuery = pool.query.bind(pool);
    pool.query = async (text, ...rest) => {
      const result = await realQuery(text, ...rest);
      if (/SET status = 'triggered'/.test(text)) throw new Error('the server stopped');
      return result;
    };
    try {
      await NukeEngine.checkExpiredDeadManSwitches();
    } finally {
      pool.query = realQuery;
    }
    assert.strictEqual(await platformSwitch(), 'triggered');
    assert.strictEqual((await NukeEngine.getOwnerDMSStatus()).status, 'triggered');
    await assert.rejects(() => NukeEngine.heartbeatOwnerDMS('usr-root-end', 'a-phrase'), { status: 409 });
    await assert.rejects(() => NukeEngine.setupOwnerDMS('usr-root-end', setting), { status: 409 });

    // Then one table cannot be emptied, first or last: the rest goes, the switch stays.
    for (const table of ['system_metrics', 'push_identity']) {
      await pool.query(`ALTER TABLE ${table} RENAME TO held_back`);
      await NukeEngine.checkExpiredDeadManSwitches();
      await pool.query(`ALTER TABLE held_back RENAME TO ${table}`);
      assert.strictEqual(await platformSwitch(), 'triggered', table);
      assert.deepStrictEqual(await people(), ['usr-root-end'], table);
    }

    await initValkey().client.ping();
    await blacklistToken('a-token');
    const foreign = ['somebody-else', `${NAMESPACE}:of-somebody-else`];
    for (const key of foreign) await initValkey().client.set(key, '1', 'EX', 60);
    await Promise.all([NukeEngine.checkExpiredDeadManSwitches(), NukeEngine.checkExpiredDeadManSwitches()]);
    assert.strictEqual(await platformSwitch(), undefined);
    assert.deepStrictEqual(await people(), []);
    assert.strictEqual(await isTokenBlacklisted('a-token'), false, 'the caches are part of it');
    assert.strictEqual(await initValkey().client.del(...foreign), 2, 'the keys of others are not');
  });
});
