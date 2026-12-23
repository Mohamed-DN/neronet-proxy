// The storage servers of the network (ADR 0059): what a device says of them, who reads it and who is told.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { nodeKey, register } = require('./helpers/nodeEnrolment');
const { settleAuditWrites } = require('../utils/audit');
const { createApp } = require('../server');
const AlertService = require('../services/AlertService');
const StorageAlerts = require('../services/StorageAlerts');

const ORG = 'org-default';
const problem = (code, severity = 'warning', subject = 'x1') => ({ code, severity, since: 1797990000, subject });

describe('alerts of the storage servers', () => {
  let db;
  let pool;
  let app;
  let nas;
  let other;
  const as = {};
  let heard;

  async function enrol() {
    const res = await register(app, {
      public_key_hex: nodeKey(),
      role: 'CLIENT_ORIGIN',
      endpoints: [],
      capability: { enabled: false, capabilities: [StorageAlerts.CAPABILITY] }
    });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return { id: res.body.assigned_node_id, credential: res.body.credential };
  }
  const beat = (node, storage, from = node) =>
    request(app)
      .post('/v4/control/heartbeat')
      .set('Authorization', `Bearer ${from.credential}`)
      .send({ node_id: node.id, storage });
  const say = async (open, { server = 'srv-1', age = 0, ends } = {}) => {
    const res = await beat(nas, [{ server, age_seconds: age, open, ends }]);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
  };
  const read = (who = 'admin') => request(app).get('/api/storage').set('Authorization', `Bearer ${as[who]}`);
  const told = async (options) => {
    heard = [];
    await AlertService.sweep(options);
    return heard.map((m) => `${m.kind} ${m.count}`).sort();
  };
  const quietFor = (time) => pool.query('UPDATE storage_servers SET heard_at = NOW() - $1::interval', [time]);

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    for (const [who, role] of [
      ['admin', 'admin'],
      ['member', 'user']
    ]) {
      const id = `usr-sto-${who}`;
      await pool.query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $1, $1, 'x', $2, $3)`,
        [id, role, ORG]
      );
      await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
        `mem-${id}`,
        id,
        ORG,
        role === 'user' ? 'member' : 'admin'
      ]);
      as[who] = await issueConsoleTestToken({ sub: id, id, username: id, role, organization_id: ORG });
    }
    nas = await enrol();
    other = await enrol();
    const ecdh = crypto.createECDH('prime256v1');
    await AlertService.addBrowser(
      'usr-sto-admin',
      ORG,
      {
        endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/x',
        keys: { p256dh: ecdh.generateKeys('base64url'), auth: crypto.randomBytes(16).toString('base64url') }
      },
      { label: 'Firefox', language: 'it' }
    );
    AlertService.setPush(async (_subscription, message) => {
      heard.push(message);
      return 'sent';
    });
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM storage_servers');
    await pool.query('DELETE FROM alerts_told');
    await pool.query('UPDATE nodes SET last_heartbeat = NOW(), is_quarantined = FALSE, admission_hold = NULL');
  });

  after(async () => {
    AlertService.setPush(null);
    await settleAuditWrites();
    await db.cleanup();
  });

  it('shows the last list of each server to the people who run the network', async () => {
    assert.deepStrictEqual((await read()).body, { servers: [] });
    await say([problem('disk-low'), problem('a-code-of-tomorrow', 'dire')]);
    await say([], { server: 'srv-2' });
    const { body } = await read();
    assert.deepStrictEqual(
      body.servers.map((s) => [s.node_id, s.server, s.silent, s.open]),
      [
        [nas.id, 'srv-1', false, [problem('disk-low'), problem('a-code-of-tomorrow', 'dire')]],
        [nas.id, 'srv-2', false, []]
      ]
    );
    assert.strictEqual((await read('member')).status, 403);

    await say([]);
    assert.deepStrictEqual((await read()).body.servers[0].open, []);
  });

  it('hides the servers of a hidden device', async () => {
    await say([problem('disk-full', 'urgent')]);
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, is_hidden) VALUES ('cmp-sto', $1, 'h', 'h', TRUE)`,
      [ORG]
    );
    const before = (await pool.query('SELECT compartment_id FROM nodes WHERE id = $1', [nas.id])).rows[0]
      .compartment_id;
    await pool.query("UPDATE nodes SET compartment_id = 'cmp-sto' WHERE id = $1", [nas.id]);
    assert.deepStrictEqual((await read()).body.servers, []);
    assert.deepStrictEqual(await told(), []);
    await pool.query('UPDATE nodes SET compartment_id = $2 WHERE id = $1', [nas.id, before]);
    assert.deepStrictEqual(await told(), ['storage 1']);
  });

  it('believes a device about itself only', async () => {
    const res = await beat(nas, [{ server: 'srv-1', age_seconds: 0, open: [problem('disk-full', 'urgent')] }], other);
    assert.notStrictEqual(res.status, 200);
    assert.deepStrictEqual((await read()).body.servers, []);
    // Nor anything but codes: a name of a file would end up on the page.
    const text = await beat(nas, [{ server: 'srv-1', age_seconds: 0, open: [problem('Photos of Anna')] }]);
    assert.strictEqual(text.status, 400);
  });

  it('keeps no more servers than a computer has, the last ones heard', async () => {
    for (let i = 0; i < 6; i++) await say([], { server: `srv-${i}`, age: 60 - i });
    assert.deepStrictEqual(
      (await read()).body.servers.map((s) => s.server),
      ['srv-2', 'srv-3', 'srv-4', 'srv-5']
    );
  });

  it('writes the same list again only to keep its time', async () => {
    const written = async () =>
      (await pool.query('SELECT xmin::text AS x, NOW() - heard_at < $1 AS fresh FROM storage_servers', ['5 seconds']))
        .rows[0];
    await say([problem('disk-low')]);
    const first = await written();
    await say([problem('disk-low')]);
    assert.strictEqual((await written()).x, first.x);
    await quietFor('40 seconds');
    await say([problem('disk-low')]);
    assert.strictEqual((await written()).fresh, true);
  });

  it('tells once of each problem, never of a notice', async () => {
    await say([problem('damage-repaired', 'notice')]);
    assert.deepStrictEqual(await told(), []);
    await say([problem('disk-low'), problem('disk-low', 'warning', 'x2'), problem('of-tomorrow', 'dire')]);
    assert.deepStrictEqual(await told(), ['storage 3']);
    await say([problem('disk-low'), problem('disk-errors', 'urgent')]);
    assert.deepStrictEqual(await told(), ['storage 1']);
    assert.deepStrictEqual(await told(), []);

    await pool.query('DELETE FROM alerts_told');
    await pool.query('UPDATE nodes SET is_quarantined = TRUE WHERE id = $1', [nas.id]);
    assert.deepStrictEqual(await told(), []);
  });

  it('gives a server that said it stops two hours', async () => {
    await say([problem('disk-low')], { ends: 'stopped' });
    assert.deepStrictEqual(await told(), ['storage 1']);
    await quietFor('119 minutes');
    const [stopped] = (await read()).body.servers;
    assert.deepStrictEqual([stopped.stopped, stopped.silent, stopped.open], [true, false, [problem('disk-low')]]);
    assert.deepStrictEqual(await told(), []);
    await quietFor('121 minutes');
    assert.deepStrictEqual(await told(), ['silent-storage 1']);
    await say([]);
    const [back] = (await read()).body.servers;
    assert.deepStrictEqual([back.stopped, back.silent, back.open], [false, false, []]);
  });

  it('forgets a server that its owner turned off', async () => {
    await say([problem('disk-low')]);
    await say([], { server: 'srv-2' });
    await told();
    await say([], { ends: 'off' });
    await say([], { ends: 'off', age: 600 });
    assert.deepStrictEqual(
      (await read()).body.servers.map((s) => s.server),
      ['srv-2']
    );
    assert.deepStrictEqual(await told(), []);
    assert.strictEqual((await pool.query('SELECT 1 FROM alerts_told WHERE ended_at IS NULL')).rowCount, 0);
  });

  it('tells when the server is silent, not when its device is', async () => {
    await say([]);
    await quietFor('4 minutes');
    assert.deepStrictEqual(await told(), []);
    await quietFor('6 minutes');
    assert.strictEqual((await read()).body.servers[0].silent, true);
    assert.deepStrictEqual(await told({ settled: false }), [], 'the control plane has only just started');
    assert.deepStrictEqual(await told(), ['silent-storage 1']);
    assert.deepStrictEqual(await told({ settled: false }), []);
    assert.strictEqual((await pool.query('SELECT 1 FROM alerts_told WHERE ended_at IS NULL')).rowCount, 1);

    await pool.query('DELETE FROM alerts_told');
    // The device went away with it.
    await pool.query("UPDATE nodes SET last_heartbeat = NOW() - INTERVAL '3 minutes' WHERE id = $1", [nas.id]);
    assert.deepStrictEqual(await told(), []);
    // It was put away, or whoever runs the computer turned the link off.
    await pool.query('UPDATE nodes SET last_heartbeat = NOW()');
    await quietFor('8 days');
    assert.deepStrictEqual(await told(), []);
    assert.deepStrictEqual((await read()).body.servers, []);
    await quietFor('6 minutes');
    await pool.query("UPDATE nodes SET node_capabilities = '{}' WHERE id = $1", [nas.id]);
    assert.deepStrictEqual(await told(), []);
  });
});
