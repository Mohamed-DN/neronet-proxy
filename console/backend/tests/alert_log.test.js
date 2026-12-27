/** What needs a hand now and what was over in the last days (ADR 0095), against a real database. */
const { describe, it, before, beforeEach, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { makeAccountsLongStanding } = require('./helpers/longStanding');
const { createApp } = require('../server');
const { settleAuditWrites } = require('../utils/audit');
const AlertLog = require('../services/AlertLog');
const AlertService = require('../services/AlertService');

const ORG = 'org-log';
const OTHER = 'org-log-other';

describe('the page of the alerts', () => {
  let db;
  let pool;
  let app;
  const as = {};

  const get = (who) => request(app).get('/api/alerts/log').set('Authorization', `Bearer ${as[who]}`);
  /** Kind, name and number of what there is now, and kind and name of what is over. */
  const seen = async (who) => {
    const { status, body } = await get(who);
    assert.strictEqual(status, 200, JSON.stringify(body));
    return {
      now: body.now.map((n) => `${n.kind} ${n.name ?? '-'} ${n.count}`).sort(),
      past: body.past.map((p) => `${p.kind} ${p.name ?? '-'}`)
    };
  };
  const hold = (id, on = true) =>
    pool.query("UPDATE nodes SET admission_hold = CASE WHEN $2 THEN 'pending_approval' END WHERE id = $1", [id, on]);
  const silent = (id, on = true) =>
    pool.query(`UPDATE nodes SET last_heartbeat = NOW() - INTERVAL '${on ? 60 : 0} minutes' WHERE id = $1`, [id]);
  const ask = (id) =>
    pool.query(
      `INSERT INTO service_requests (id, service_id, user_id, minutes) VALUES ($1, 'svc-log', 'usr-log-member', 60)`,
      [id]
    );
  const answered = () => pool.query("UPDATE service_requests SET status = 'approved', decided_at = NOW()");

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    await pool.query(
      `INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'Home', 'log'), ('${OTHER}', 'Else', 'log-other')`
    );
    for (const [who, role, org] of [
      ['owner', 'super-admin', ORG],
      ['admin', 'admin', ORG],
      ['member', 'user', ORG],
      ['stranger', 'admin', OTHER]
    ]) {
      const id = `usr-log-${who}`;
      await pool.query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $2, $3, 'x', $4, $5)`,
        [id, `log${who}`, `${who}@log.local`, role, org]
      );
      await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
        `mem-log-${who}`,
        id,
        org,
        role === 'user' ? 'member' : 'admin'
      ]);
      as[who] = await issueConsoleTestToken({ id, username: `log${who}`, role, organization_id: org });
    }
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, is_hidden) VALUES ('cmp-log', '${ORG}', 'h', 'h', TRUE)`
    );
    for (const [i, id] of ['log-nas', 'log-exit'].entries()) {
      await pool.query(
        `INSERT INTO nodes (id, user_id, name, public_key, role, organization_id, overlay_ipv4, overlay_ipv6, last_heartbeat, is_healthy)
         VALUES ($1, 'usr-log-owner', $1, $2, 'EXIT_BRIDGE', '${ORG}', $3, $4, NOW(), TRUE)`,
        [id, crypto.randomBytes(32).toString('hex'), `100.90.1.${i + 1}`, `fd90::1:${i + 1}`]
      );
    }
    await pool.query(
      `INSERT INTO services (id, organization_id, node_id, name, port) VALUES ('svc-log', '${ORG}', 'log-nas', 'Photos', 2283)`
    );
  });

  beforeEach(async () => {
    await makeAccountsLongStanding(pool);
    await pool.query('DELETE FROM service_requests');
    await pool.query('UPDATE nodes SET last_heartbeat = NOW(), admission_hold = NULL, compartment_id = NULL');
    await pool.query('UPDATE privacy_settings SET show_past = TRUE, past_since = NULL');
    await AlertLog.keep();
    await pool.query('DELETE FROM alert_log');
  });

  after(async () => {
    await settleAuditWrites();
    await db.cleanup();
  });

  it('is for who is told, and each organisation reads its own', async () => {
    await hold('log-nas');
    await AlertLog.keep();
    assert.strictEqual((await get('member')).status, 403);
    assert.deepStrictEqual(await seen('stranger'), { now: [], past: [] });
    assert.deepStrictEqual(await seen('admin'), { now: ['device log-nas 1'], past: [] });
    const { body } = await get('admin');
    assert.deepStrictEqual(body.now[0].target, { type: 'device', id: 'log-nas' });
    await hold('log-nas', false);
    await AlertLog.keep();
    assert.deepStrictEqual(await seen('admin'), { now: [], past: ['device log-nas'] });
    assert.deepStrictEqual(await seen('stranger'), { now: [], past: [] });
  });

  it('shows at once what there is, together where it is the same thing, and since when', async () => {
    await ask('r1');
    await AlertLog.keep();
    await pool.query("UPDATE alert_log SET began_at = NOW() - INTERVAL '2 hours'");
    await pool.query("UPDATE service_requests SET user_id = 'usr-log-stranger'");
    await ask('r2');
    const { body } = await get('admin');
    assert.deepStrictEqual(
      body.now.map((n) => [n.kind, n.name, n.count, n.target]),
      [['request', 'Photos', 2, { type: 'service', id: 'svc-log' }]]
    );
    assert.ok(Date.now() - Date.parse(body.now[0].since) > 7_000_000, 'the first of them');
  });

  it('goes on with one that comes back within the hour, and begins another after it', async () => {
    const again = async () => {
      for (const on of [true, false]) {
        await silent('log-exit', on);
        await AlertLog.keep();
      }
    };
    await again();
    await again();
    assert.deepStrictEqual((await seen('admin')).past, ['silent log-exit']);
    await pool.query("UPDATE alert_log SET ended_at = NOW() - INTERVAL '61 minutes'");
    await again();
    assert.deepStrictEqual((await seen('admin')).past, ['silent log-exit', 'silent log-exit']);
  });

  it('does not end the silence of a device because the server has just started', async () => {
    await silent('log-exit');
    await hold('log-nas');
    await AlertLog.keep();
    await hold('log-nas', false);
    await AlertLog.keep({ settled: false });
    const { rows } = await pool.query('SELECT kind FROM alert_log WHERE ended_at IS NULL');
    assert.deepStrictEqual(rows, [{ kind: 'silent' }]);
    // No kind that waits for it was forgotten.
    const waits = AlertService.OPEN.split('UNION ALL').filter((one) => /\$1/.test(one.replace(/--.*/g, '')));
    const { rows: late } = await pool.query(
      `SELECT one FROM unnest($1::text[]) one WHERE one NOT SIMILAR TO ${AlertService.LATE}`,
      [waits.map((one) => one.match(/'([a-z-]+):?'/)[1])]
    );
    assert.deepStrictEqual([waits.length > 5, late], [true, []]);
  });

  it('two instances at once write each alert once', async () => {
    await hold('log-nas');
    await silent('log-exit');
    await Promise.all(Array.from({ length: 6 }, () => AlertLog.keep()));
    assert.strictEqual((await pool.query('SELECT 1 FROM alert_log')).rowCount, 2);
  });

  it('says nothing of a hidden device, also of before it was hidden, and forgets it', async () => {
    await hold('log-nas');
    await ask('r1');
    await AlertLog.keep();
    await hold('log-nas', false);
    await answered();
    await AlertLog.keep();
    assert.strictEqual((await seen('admin')).past.length, 2);
    await pool.query("UPDATE nodes SET compartment_id = 'cmp-log' WHERE id = 'log-nas'");
    assert.deepStrictEqual((await seen('admin')).past, []);
    await AlertLog.keep();
    assert.strictEqual((await pool.query('SELECT 1 FROM alert_log')).rowCount, 0);
    // Also where the line does not know on which device it stands.
    await pool.query(
      `INSERT INTO alert_log (subject, kind, organization_id, platform, target, ended_at)
       VALUES ('x', 'device', '${ORG}', FALSE, 'device:log-nas', NOW()), ('y', 'request', '${ORG}', FALSE, 'service:svc-log', NOW())`
    );
    assert.deepStrictEqual((await seen('admin')).past, ['request -', 'device -']);
  });

  it('forgets a device that is hidden and deleted at once, and keeps the lines of any other', async () => {
    const add = (id) =>
      pool.query(
        `INSERT INTO nodes (id, user_id, name, public_key, organization_id, overlay_ipv4, overlay_ipv6, last_heartbeat)
         VALUES ($1, 'usr-log-owner', $1, $2, '${ORG}', '100.90.1.9', 'fd90::1:9', NOW())`,
        [id, crypto.randomBytes(32).toString('hex')]
      );
    for (const [id, group] of [
      ['log-secret', 'cmp-log'],
      ['log-plain', null]
    ]) {
      await add(id);
      await hold(id);
      await AlertLog.keep();
      await pool.query('UPDATE nodes SET compartment_id = $2 WHERE id = $1', [id, group]);
      await pool.query('DELETE FROM nodes WHERE id = $1', [id]);
    }
    await AlertLog.keep();
    assert.deepStrictEqual((await seen('admin')).past, ['device -']);
    const { rows } = await pool.query('SELECT node_id FROM alert_log');
    assert.deepStrictEqual(rows, [{ node_id: 'log-plain' }]);
  });

  it('shows a person their own new device, and no line while it is hidden, though that rings', async () => {
    await pool.query(
      `INSERT INTO own_devices (node_id, user_id, public_key_hex, by_administrator)
       SELECT id, 'usr-log-admin', public_key, FALSE FROM nodes WHERE id = 'log-nas'`
    );
    try {
      assert.deepStrictEqual((await seen('admin')).now, ['own-device log-nas 1']);
      assert.deepStrictEqual((await seen('owner')).now, []);
      await pool.query("UPDATE nodes SET compartment_id = 'cmp-log' WHERE id = 'log-nas'");
      await AlertLog.keep();
      assert.deepStrictEqual(await seen('admin'), { now: [], past: [] });
      assert.strictEqual((await pool.query('SELECT 1 FROM alert_log')).rowCount, 0);
      const { rows } = await pool.query(AlertService.OPEN, [true, AlertService.EXIT_ROLES]);
      assert.ok(rows.some((f) => f.kind === 'own-device'));
    } finally {
      await pool.query('DELETE FROM own_devices');
    }
  });

  it('leaves out when a device was silent while the past of the devices is off, and what was before', async (t) => {
    t.mock.method(AlertService, 'silenceIsKnown', async () => true);
    await silent('log-exit');
    await hold('log-nas');
    await AlertLog.keep();
    await pool.query(
      `INSERT INTO privacy_settings (show_past) VALUES (FALSE) ON CONFLICT (only_row) DO UPDATE SET show_past = FALSE`
    );
    assert.strictEqual((await seen('admin')).now.length, 2, 'what needs a hand now is said all the same');
    const { body } = await get('admin');
    assert.deepStrictEqual(
      body.now.map((n) => [n.kind, 'since' in n]),
      [
        ['device', true],
        ['silent', false]
      ]
    );
    await silent('log-exit', false);
    await hold('log-nas', false);
    await AlertLog.keep();
    assert.deepStrictEqual((await seen('admin')).past, ['device log-nas']);
    await pool.query('UPDATE privacy_settings SET show_past = TRUE, past_since = NOW()');
    assert.deepStrictEqual((await seen('admin')).past, ['device log-nas']);
  });

  it('tells of an administrator to the others and not to them, and keeps no name', async () => {
    await pool.query(
      `INSERT INTO alert_log (subject, kind, organization_id, about, platform, target, ended_at)
       VALUES ('administrator:x', 'administrator', '${ORG}', 'usr-log-admin', FALSE, 'person:usr-log-admin', NOW()),
              ('password:x', 'password', '${ORG}', 'usr-log-admin', FALSE, NULL, NOW()),
              ('server-off:x', 'server-off', 'org-default', NULL, TRUE, NULL, NOW())`
    );
    assert.deepStrictEqual((await seen('admin')).past, ['password -']);
    assert.deepStrictEqual((await seen('owner')).past.sort(), ['administrator logadmin', 'server-off -']);
    const { rows } = await pool.query('SELECT * FROM alert_log');
    assert.ok(!JSON.stringify(rows).includes('logadmin'));
  });

  it('keeps the entry of a deleted device without its name, seven days, and so many', async () => {
    await pool.query(
      `INSERT INTO alert_log (subject, kind, organization_id, platform, target, node_id, began_at, ended_at)
       SELECT 'device:gone' || i, 'device', '${ORG}', FALSE, 'device:gone', 'gone', NOW() - INTERVAL '9 days',
              NOW() - make_interval(mins => i) FROM generate_series(1, ${AlertLog.KEEP_AT_MOST + 20}) i
       UNION ALL SELECT 'device:old', 'device', '${ORG}', FALSE, NULL, NULL, NOW() - INTERVAL '9 days', NOW() - INTERVAL '8 days'`
    );
    const { body } = await get('admin');
    assert.strictEqual(body.past.length, 200);
    assert.deepStrictEqual(Object.keys(body.past[0]), ['kind', 'since', 'ended_at']);
    await hold('log-nas');
    await AlertLog.keep();
    const { rows } = await pool.query(
      "SELECT COUNT(*)::int AS n, BOOL_OR(subject = 'device:old') AS old FROM alert_log"
    );
    assert.deepStrictEqual(rows[0], { n: AlertLog.KEEP_AT_MOST, old: false });
  });

  it('knows a kind and a place for every alert there can be', async () => {
    const { fields } = await pool.query(AlertService.OPEN, [true, AlertService.EXIT_ROLES]);
    assert.deepStrictEqual(fields.map((f) => f.name).slice(-4), ['about', 'platform', 'target', 'node_id']);
  });
});
