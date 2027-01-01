// Privacy (ADR 0052): the history has an end that leaves the rest verifiable, and can do without addresses.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { settleAuditWrites } = require('../utils/audit');
const { createApp } = require('../server');
const { AuditChainService } = require('../services/AuditChainService');
const PrivacyService = require('../services/PrivacyService');

const DAY = 86_400_000;

describe('privacy', () => {
  let db;
  let pool;
  let app;
  const as = {};

  const get = (who) => request(app).get('/api/privacy').set('Authorization', `Bearer ${as[who]}`);
  const put = (who, body) => request(app).put('/api/privacy').set('Authorization', `Bearer ${as[who]}`).send(body);
  const verify = () => AuditChainService.verifyChain();

  /** An entry written `days` ago, by moving the clock the service reads. */
  async function wrote(days, extra = {}) {
    const real = Date;
    const at = real.now() - days * DAY;
    global.Date = class extends real {
      constructor(...args) {
        super(...(args.length ? args : [at]));
      }
      static now() {
        return at;
      }
    };
    try {
      return await AuditChainService.appendEvent({
        eventType: 'TEST',
        message: `${days} days ago`,
        ipAddress: '203.0.113.9',
        ...extra
      });
    } finally {
      global.Date = real;
    }
  }

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    for (const [name, role] of [
      ['root', 'super-admin'],
      ['admin', 'admin'],
      ['anna', 'user']
    ]) {
      const id = `usr-prv-${name}`;
      await pool.query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id)
         VALUES ($1::varchar, $1::varchar, $1::varchar || '@example.test', 'x', $2, 'org-default')`,
        [id, role]
      );
      as[name] = await issueConsoleTestToken({
        id,
        username: id,
        role,
        organization_id: 'org-default',
        // The person who runs the server, with the hidden groups opened.
        compartment_access: name === 'root' ? 'root' : 'standard'
      });
    }
  });

  beforeEach(async () => {
    await settleAuditWrites();
    await pool.query('TRUNCATE audit_events, audit_checkpoints, audit_chain_starts');
    await pool.query('DELETE FROM organization_legal_holds');
    await pool.query(
      'UPDATE privacy_settings SET history_days = NULL, record_addresses = TRUE, show_past = TRUE, past_since = NULL'
    );
  });

  after(async () => {
    await settleAuditWrites();
    await db.cleanup();
  });

  it('gives a new server an end, and leaves alone the history of one that has some', async () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const sql = fs.readFileSync(path.join(__dirname, '../db/migrations/092_privacy.sql'), 'utf8');
    const term = async () => {
      await pool.query('DELETE FROM privacy_settings');
      await pool.query(sql);
      return (await pool.query('SELECT history_days FROM privacy_settings')).rows[0].history_days;
    };
    assert.strictEqual(await term(), 90);
    await wrote(400);
    assert.strictEqual(await term(), null);
  });

  it('tells everybody what is kept, only the person who runs the server of the history, and nobody how much', async () => {
    await wrote(5);
    const member = (await get('anna')).body;
    assert.strictEqual(member.history_days, null);
    assert.strictEqual(member.keeps.decoys_days, 90);
    assert.strictEqual(member.keeps.apps_days, 90);
    assert.strictEqual(member.keeps.traffic_days, 7);
    assert.strictEqual(member.keeps.alerts_days, 7);
    assert.strictEqual(member.may_change, false);
    assert.strictEqual(member.show_past, true);
    assert.strictEqual(member.history, undefined);
    const root = (await get('root')).body;
    // No session is shown every entry, so none is told how many there are.
    assert.deepStrictEqual(Object.keys(root.history).sort(), ['copies', 'oldest', 'on_hold']);
    assert.strictEqual(root.history.on_hold, false);
    assert.strictEqual((await request(app).get('/api/privacy')).status, 401);
  });

  it('lets only the person who runs the server change it', async () => {
    const body = { history_days: 30, record_addresses: false };
    assert.strictEqual((await put('anna', body)).status, 403);
    assert.strictEqual((await put('admin', body)).status, 403);
    for (const wrong of [
      { ...body, history_days: 7 },
      { history_days: 30 },
      { record_addresses: true },
      { ...body, show_past: 'no' }
    ]) {
      assert.strictEqual((await put('root', wrong)).status, 400, JSON.stringify(wrong));
    }
  });

  it('hides the past of the devices, says so to everybody and in the log, and leaves it to an older page', async () => {
    const body = { history_days: null, record_addresses: true };
    const last = async () => {
      await settleAuditWrites();
      return (await pool.query('SELECT message FROM audit_events ORDER BY sequence_num DESC LIMIT 1')).rows[0].message;
    };
    assert.strictEqual((await put('admin', { ...body, show_past: false })).status, 403);
    assert.strictEqual((await put('root', { ...body, show_past: false })).body.show_past, false);
    assert.strictEqual(
      await last(),
      'History kept for no end, with network addresses; past of the devices hidden on the map'
    );
    assert.strictEqual((await get('anna')).body.show_past, false);
    // A page from before the setting does not send it, and must not turn it on again.
    assert.strictEqual((await put('root', body)).body.show_past, false);
    assert.strictEqual(await last(), 'History kept for no end, with network addresses');
    assert.strictEqual((await put('root', { ...body, show_past: true })).body.show_past, true);
    assert.match(await last(), /shown on the map$/);
  });

  it('removes what is past the term at once, and the rest still verifies and goes on', async () => {
    for (const days of [200, 120, 95, 50]) await wrote(days);
    await AuditChainService.createCheckpoint();
    const res = await put('root', { history_days: 90, record_addresses: true });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.stopped, null);
    const left = await pool.query('SELECT message FROM audit_events ORDER BY sequence_num');
    assert.deepStrictEqual(
      left.rows.map((row) => row.message),
      ['50 days ago', 'History kept for 90 days, with network addresses']
    );
    await wrote(0);
    const report = await verify();
    assert.strictEqual(report.valid, true, JSON.stringify(report));
    assert.strictEqual(report.removed_before_sequence, 4);
    assert.strictEqual(report.checkpoints_verified, 1);
    assert.strictEqual((await AuditChainService.verifyChain({ fromSequence: 5 })).valid, true);
    const gone = await AuditChainService.verifyChain({ fromSequence: 1, toSequence: 2 });
    assert.deepStrictEqual([gone.valid, gone.reason], [false, 'RANGE_REMOVED']);
  });

  it('shortens again, in several steps, and never takes the newest entry', async () => {
    for (let i = 0; i < 7; i += 1) await wrote(300 - i);
    assert.deepStrictEqual(await AuditChainService.removeBefore(new Date(Date.now() - 297.5 * DAY), { batch: 2 }), {
      removed: 3
    });
    assert.deepStrictEqual(await AuditChainService.removeBefore(new Date(), { batch: 2 }), { removed: 3 });
    assert.deepStrictEqual(await AuditChainService.removeBefore(new Date()), { removed: 0 });
    assert.strictEqual((await verify()).events_count, 1);
    await wrote(0);
    assert.strictEqual((await verify()).valid, true);
    assert.strictEqual((await pool.query('SELECT 1 FROM audit_chain_starts')).rowCount, 1);
  });

  it('still notices a beginning that somebody else removed', async () => {
    for (const days of [200, 150, 100, 50, 40]) await wrote(days);
    await pool.query('DELETE FROM audit_events WHERE sequence_num <= 2');
    assert.strictEqual((await verify()).reason, 'GAP_IN_SEQUENCE');

    // The same with a start of their own making, and with a real one moved forward.
    const next = (await pool.query('SELECT prev_hash FROM audit_events WHERE sequence_num = 3')).rows[0].prev_hash;
    await pool.query(`INSERT INTO audit_chain_starts VALUES (2, $1, 3, TRUE, $2)`, [next, 'ab'.repeat(64)]);
    assert.strictEqual((await verify()).reason, 'START_UNVERIFIABLE');
  });

  it('notices an entry forged below the start, and removes nothing over it', async () => {
    for (const days of [200, 150, 50, 40]) await wrote(days);
    await AuditChainService.removeBefore(new Date(Date.now() - 100 * DAY));
    await pool.query(
      `INSERT INTO audit_events (sequence_num, prev_hash, entry_hash, event_type, severity, message, created_at)
       VALUES (2, $1, $1, 'TEST', 'info', 'forged', NOW() - INTERVAL '150 days')`,
      ['0'.repeat(64)]
    );
    assert.strictEqual((await verify()).reason, 'BELOW_START');
    assert.strictEqual((await AuditChainService.verifyChain({ fromSequence: 4 })).reason, 'BELOW_START');
    assert.deepStrictEqual(await AuditChainService.removeBefore(new Date(Date.now() - 45 * DAY)), {
      removed: 0,
      stopped: 'BELOW_START'
    });
  });

  it('is whole on a database with the sample data', async () => {
    await pool.query('DELETE FROM audit_events');
    await require('../db/seed').seedPostgresDatabase(pool);
    const report = await verify();
    assert.deepStrictEqual([report.valid, report.events_count], [true, 1], JSON.stringify(report));
  });

  it('notices entries that no range contains', async () => {
    for (const days of [50, 40]) await wrote(days);
    for (const [number, reason] of [
      [null, 'NO_SEQUENCE'],
      [0, 'BELOW_START'],
      [-3, 'BELOW_START']
    ]) {
      await pool.query(
        `INSERT INTO audit_events (sequence_num, prev_hash, entry_hash, event_type, severity, message)
         VALUES ($1, $2, $2, 'TEST', 'info', 'forged')`,
        [number, '0'.repeat(64)]
      );
      assert.strictEqual((await verify()).reason, reason, String(number));
      await pool.query("DELETE FROM audit_events WHERE message = 'forged'");
    }
    assert.strictEqual((await verify()).valid, true);
  });

  it('notices a shortened history that was emptied, also after new entries', async () => {
    for (const days of [200, 150, 50, 40]) await wrote(days);
    await AuditChainService.removeBefore(new Date(Date.now() - 100 * DAY));
    await pool.query('DELETE FROM audit_events');
    assert.strictEqual((await verify()).reason, 'TRUNCATED');
    await wrote(0);
    await wrote(0);
    assert.strictEqual((await verify()).reason, 'GAP_IN_SEQUENCE');
  });

  it('stops at a legal hold that comes while it is removing', async () => {
    for (const days of [200, 190, 180, 170, 50]) await wrote(days);
    const { verifyChain } = AuditChainService;
    let batches = 0;
    AuditChainService.verifyChain = async (range) => {
      const report = await verifyChain(range);
      batches += 1;
      if (batches === 2) {
        await pool.query(
          `INSERT INTO organization_legal_holds (id, organization_id, reason, imposed_by_user_id, active)
           SELECT 'hold-mid', 'org-default', 'x', id, TRUE FROM users LIMIT 1`
        );
      }
      return report;
    };
    try {
      assert.deepStrictEqual(await AuditChainService.removeBefore(new Date(Date.now() - 100 * DAY), { batch: 2 }), {
        removed: 2,
        stopped: 'legal_hold'
      });
    } finally {
      AuditChainService.verifyChain = verifyChain;
      await pool.query("DELETE FROM organization_legal_holds WHERE id = 'hold-mid'");
    }
    assert.strictEqual((await verify()).valid, true);
  });

  it('notices a signed start that was moved or taken away', async () => {
    for (const days of [200, 150, 50, 40]) await wrote(days);
    await AuditChainService.removeBefore(new Date(Date.now() - 100 * DAY));
    const { rows } = await pool.query('SELECT entry_hash FROM audit_events WHERE sequence_num = 3');
    await pool.query('UPDATE audit_chain_starts SET last_removed_sequence = 3, last_removed_hash = $1', [
      rows[0].entry_hash
    ]);
    await pool.query('DELETE FROM audit_events WHERE sequence_num = 3');
    assert.strictEqual((await verify()).reason, 'START_UNVERIFIABLE');
    await pool.query('DELETE FROM audit_chain_starts');
    assert.strictEqual((await verify()).reason, 'GAP_IN_SEQUENCE');
  });

  it('keeps an old part that somebody changed, because it is the evidence', async () => {
    for (const days of [200, 150, 50]) await wrote(days);
    await pool.query("UPDATE audit_events SET message = 'nothing happened' WHERE sequence_num = 2");
    const res = await put('root', { history_days: 90, record_addresses: true });
    assert.strictEqual(res.body.stopped, 'HASH_TAMPERED');
    assert.strictEqual((await pool.query('SELECT 1 FROM audit_events WHERE sequence_num <= 3')).rowCount, 3);
  });

  it('removes nothing under a legal hold', async () => {
    await wrote(200);
    await wrote(1);
    await pool.query(
      `INSERT INTO organization_legal_holds (id, organization_id, reason, imposed_by_user_id, active)
       VALUES ('hold-prv', 'org-default', 'x', 'usr-prv-root', TRUE)`
    );
    const res = await put('root', { history_days: 30, record_addresses: true });
    assert.strictEqual(res.body.stopped, 'legal_hold');
    assert.strictEqual(res.body.history.on_hold, true);
    assert.strictEqual((await pool.query('SELECT 1 FROM audit_events WHERE sequence_num = 1')).rowCount, 1);
  });

  it('writes no address once told so, and forgets those of the open sessions', async () => {
    const addresses = () => pool.query('SELECT 1 FROM refresh_tokens WHERE ip_address IS NOT NULL');
    await issueConsoleTestToken({ id: 'usr-prv-anna', username: 'usr-prv-anna', role: 'user' });
    assert.strictEqual((await put('root', { history_days: null, record_addresses: false })).status, 200);
    assert.strictEqual((await addresses()).rowCount, 0);
    await wrote(0, { userAgent: 'a browser' });
    await issueConsoleTestToken({ id: 'usr-prv-anna', username: 'usr-prv-anna', role: 'user' });
    assert.strictEqual((await addresses()).rowCount, 0);
    const kept = await pool.query('SELECT 1 FROM audit_events WHERE ip_address IS NOT NULL OR user_agent IS NOT NULL');
    assert.strictEqual(kept.rowCount, 0);
    assert.strictEqual((await verify()).valid, true);
  });

  it('forgets what expired, and nothing that is still in use', async () => {
    const live = (await pool.query('SELECT COUNT(*)::int AS n FROM console_sessions')).rows[0].n;
    await pool.query(
      `INSERT INTO console_sessions (id, user_id, issued_organization_id, created_at, expires_at)
       VALUES (gen_random_uuid(), 'usr-prv-anna', 'org-default', NOW() - INTERVAL '9 days', NOW() - INTERVAL '2 days')`
    );
    const invite = (id, when) =>
      pool.query(
        `INSERT INTO invitations (id, organization_id, token_hash, code_hash, role, created_by, created_at, expires_at)
         VALUES ($1::varchar, 'org-default', md5($1) || md5($1), md5($1) || md5($1), 'member', 'usr-prv-root', NOW() + $2::interval - INTERVAL '1 day', NOW() + $2::interval)`,
        [id, when]
      );
    await invite('inv-old', '-100 days');
    await invite('inv-new', '1 day');
    for (const statement of PrivacyService.EXPIRED) await pool.query(statement);
    assert.strictEqual((await pool.query('SELECT COUNT(*)::int AS n FROM console_sessions')).rows[0].n, live);
    assert.deepStrictEqual((await pool.query('SELECT id FROM invitations')).rows, [{ id: 'inv-new' }]);
    assert.strictEqual((await get('anna')).status, 200);
  });
});
