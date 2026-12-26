// The storage servers of the network (ADR 0059): what a device says of them, who reads it and who is told.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { makeAccountsLongStanding } = require('./helpers/longStanding');
const { nodeKey, register } = require('./helpers/nodeEnrolment');
const { settleAuditWrites } = require('../utils/audit');
const { createApp } = require('../server');
const AlertService = require('../services/AlertService');
const FileSpaces = require('../services/FileSpaces');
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
    await makeAccountsLongStanding(pool); // a new administrator would be told of too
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
      body.servers.map((s) => [s.node_id, s.server, s.state, s.open]),
      [
        [nas.id, 'srv-1', 'heard', [problem('disk-low'), problem('a-code-of-tomorrow', 'dire')]],
        [nas.id, 'srv-2', 'heard', []]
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
    await say([problem('disk-low', 'warning', 'x3')]);
    assert.deepStrictEqual(await told(), []);

    await pool.query('DELETE FROM alerts_told');
    await pool.query('UPDATE nodes SET is_quarantined = TRUE WHERE id = $1', [nas.id]);
    assert.deepStrictEqual(await told(), []);
  });

  it('tells of a second disk, and of a warning that becomes urgent', async () => {
    const tenMinutesLater = () => pool.query("UPDATE alerts_told SET told_at = told_at - INTERVAL '11 minutes'");
    await say([problem('disk-worn')]);
    assert.deepStrictEqual(await told(), ['storage 1']);
    await tenMinutesLater();
    await say([problem('disk-worn'), problem('disk-worn', 'warning', 'x2')]);
    assert.deepStrictEqual(await told(), ['storage 1']);
    await tenMinutesLater();
    await say([problem('disk-worn', 'urgent'), problem('disk-worn', 'warning', 'x2')]);
    assert.deepStrictEqual(await told(), ['storage 1']);
    await tenMinutesLater();
    assert.deepStrictEqual(await told(), []);
  });

  it('is not held back by times from before the clock was set back', async () => {
    await say([problem('disk-low')]);
    await told();
    await pool.query("UPDATE alerts_told SET told_at = NOW() + INTERVAL '3 hours'");
    await say([problem('disk-low'), problem('disk-errors', 'urgent')]);
    assert.deepStrictEqual(await told(), ['storage 1']);

    await pool.query('DELETE FROM alerts_told');
    await say([]);
    await quietFor('6 minutes');
    await pool.query("UPDATE storage_servers SET resumed_at = NOW() + INTERVAL '3 hours'");
    assert.deepStrictEqual(await told(), ['silent-storage 1']);
  });

  it('lets one device ring once in ten minutes, whatever it thinks of', async () => {
    const rings = [];
    for (let i = 0; i < 6; i++) {
      await say([problem(`invented-${i}`, 'urgent', `s${i}`)], { server: `srv-${i}` });
      rings.push(...(await told()));
    }
    assert.deepStrictEqual(rings, ['storage 1']);
    assert.strictEqual((await pool.query('SELECT 1 FROM alerts_told')).rowCount, 1);
    // Another device is not held back by it.
    await beat(other, [{ server: 'srv-o', age_seconds: 0, open: [problem('disk-errors', 'urgent')] }]);
    assert.deepStrictEqual(await told(), ['storage 1']);
    // What had to wait is told, all at once.
    await pool.query("UPDATE alerts_told SET told_at = NOW() - INTERVAL '11 minutes'");
    assert.deepStrictEqual(await told(), ['storage 4'], 'of the servers it still has');
    assert.deepStrictEqual(await told(), []);
  });

  it('starts the time of a server anew when its device comes back', async () => {
    const awayFor = (time) =>
      pool.query('UPDATE nodes SET last_heartbeat = NOW() - $1::interval WHERE id = $2', [time, nas.id]);
    /** The device is heard, and its heartbeat is counted. */
    const isBack = async () => {
      assert.strictEqual((await beat(nas)).status, 200);
      await awayFor('0 seconds');
    };
    const state = async () => (await read()).body.servers[0].state;
    await say([]);
    await quietFor('8 hours');
    await awayFor('8 hours');
    assert.strictEqual(await state(), 'unheard');
    await isBack();
    assert.deepStrictEqual(await told(), []);
    assert.strictEqual(await state(), 'unheard');
    await pool.query("UPDATE storage_servers SET resumed_at = NOW() - INTERVAL '6 minutes'");
    assert.deepStrictEqual(await told(), ['silent-storage 1']);

    await pool.query('DELETE FROM alerts_told');
    await say([], { ends: 'stopped' });
    await quietFor('8 hours');
    await awayFor('8 hours');
    await isBack();
    assert.deepStrictEqual(await told(), []);
    assert.strictEqual(await state(), 'stopped');
    await pool.query("UPDATE storage_servers SET resumed_at = NOW() - INTERVAL '121 minutes'");
    assert.deepStrictEqual(await told(), ['silent-storage 1']);

    // A device that was never away changes nothing.
    await pool.query('UPDATE storage_servers SET resumed_at = NULL');
    await isBack();
    assert.strictEqual((await pool.query('SELECT resumed_at FROM storage_servers')).rows[0].resumed_at, null);
  });

  it('believes no time that is still to come', async () => {
    await say([]);
    await quietFor('-3 hours');
    await say([]);
    const { rows } = await pool.query('SELECT heard_at <= NOW() AS past FROM storage_servers');
    assert.strictEqual(rows[0].past, true);
  });

  it('gives a server that said it stops two hours', async () => {
    await say([problem('disk-low')], { ends: 'stopped' });
    assert.deepStrictEqual(await told(), ['storage 1']);
    await quietFor('119 minutes');
    const [stopped] = (await read()).body.servers;
    assert.deepStrictEqual([stopped.state, stopped.open], ['stopped', [problem('disk-low')]]);
    assert.deepStrictEqual(await told(), []);
    await pool.query("UPDATE alerts_told SET told_at = NOW() - INTERVAL '11 minutes'");
    await quietFor('121 minutes');
    assert.deepStrictEqual(await told(), ['silent-storage 1']);
    await say([]);
    const [back] = (await read()).body.servers;
    assert.deepStrictEqual([back.state, back.open], ['heard', []]);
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
    assert.strictEqual((await read()).body.servers[0].state, 'silent');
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
    assert.strictEqual((await read()).body.servers[0].state, 'unheard');
    await pool.query('UPDATE nodes SET node_capabilities = $1 WHERE id = $2', [[StorageAlerts.CAPABILITY], nas.id]);
  });

  describe('of a file server without a node', () => {
    let provider;
    let token;
    const bring = (storage, { spaces = true, by = token } = {}) =>
      request(app)
        .put('/api/spaces/provider/storage')
        .set('Authorization', `Bearer ${by}`)
        .send(typeof storage === 'string' ? storage : { spaces, storage });
    const list = (open, more = {}) => [{ server: 'srv-1', age_seconds: 0, open, ...more }];
    const later = (what, time) =>
      pool.query(
        what === 'program'
          ? 'UPDATE space_providers SET storage_said_at = NOW() - $1::interval'
          : 'UPDATE provider_storage SET heard_at = NOW() - $1::interval',
        [time]
      );
    const mayRingAgain = () => pool.query("UPDATE alerts_told SET told_at = NOW() - INTERVAL '11 minutes'");

    beforeEach(async () => {
      await pool.query('DELETE FROM space_providers');
      ({
        provider: { id: provider },
        token
      } = await FileSpaces.addProvider(
        ORG,
        { name: 'Casa', host: 'fs.example.org', max_gib: 100, everyone_may_ask: true },
        { actorId: 'usr-sto-admin', seesHidden: false }
      ));
    });
    after(() => pool.query('DELETE FROM space_providers'));

    it('shows and tells what its program brings', async () => {
      await bring(list([problem('disk-low')])).expect(204);
      const [server] = (await read()).body.servers;
      assert.deepStrictEqual(
        [server.provider_id, server.node_id, server.device_name, server.state, server.open],
        [provider, undefined, 'Casa', 'heard', [problem('disk-low')]]
      );
      assert.strictEqual((await read('member')).status, 403);
      assert.deepStrictEqual(await told(), ['storage 1']);
      assert.deepStrictEqual(await told(), []);
      // One program does not ring all the time.
      await bring(list([problem('disk-low'), problem('disk-errors', 'urgent')])).expect(204);
      assert.deepStrictEqual(await told(), []);
      await mayRingAgain();
      assert.deepStrictEqual(await told(), ['storage 1']);
      await bring(list([], { ends: 'off' })).expect(204);
      assert.deepStrictEqual((await read()).body.servers, []);
      await later('program', '20 minutes');
      assert.deepStrictEqual(await told(), []);
    });

    it('takes no list that a device could not send', async () => {
      const open = [problem('disk-low')];
      for (const storage of [
        undefined,
        {},
        list([{ ...open[0], file: '/home/anna/letter.odt' }]),
        list([{ ...open[0], code: 'Disk Low' }]),
        list(Array(257).fill(open[0])),
        list(open, { server: '../x' }),
        list(open, { age_seconds: -1 }),
        list(open, { ends: 'later' }),
        Array(5).fill(list(open)[0])
      ]) {
        const res = await bring(storage);
        assert.strictEqual(res.status, 400, JSON.stringify(storage)?.slice(0, 200));
      }
      await bring(list(open), { spaces: 'yes' }).expect(400);
      assert.strictEqual((await pool.query('SELECT 1 FROM provider_storage')).rowCount, 0);
    });

    it('a token brings the lists of its own file server, and they end with it', async () => {
      const other = await FileSpaces.addProvider(
        ORG,
        { name: 'Attic', host: 'attic.example.org', max_gib: 1, everyone_may_ask: false },
        { actorId: 'usr-sto-admin', seesHidden: false }
      );
      await bring(list([problem('disk-low')])).expect(204);
      await bring(list([]), { by: other.token }).expect(204);
      assert.deepStrictEqual(
        (await read()).body.servers.map((s) => [s.device_name, s.open.length]),
        [
          ['Attic', 0],
          ['Casa', 1]
        ]
      );
      await bring(list([]), { by: `nfs_${'a'.repeat(43)}` }).expect(401);

      const before = await FileSpaces.providerOf(token);
      const { token: next } = await FileSpaces.replaceToken(ORG, provider);
      await bring(list([])).expect(401);
      // A request that came in just before the token ended.
      assert.strictEqual(await FileSpaces.storage(before, { givesSpaces: true, reports: list([]) }), false);
      assert.deepStrictEqual(
        (await read()).body.servers.map((s) => s.device_name),
        ['Attic']
      );
      await bring(list([]), { by: next }).expect(204);
      await FileSpaces.removeProvider(ORG, provider);
      assert.strictEqual((await read()).body.servers.length, 1);
    });

    it('neither way hides what the other says, and the same is told once', async () => {
      await bring(list([problem('disk-low')])).expect(204);
      await say([]);
      assert.deepStrictEqual(await told(), ['storage 1'], 'a device cannot say that all is well');
      await pool.query('DELETE FROM alerts_told');
      await say([problem('disk-low')]);
      assert.deepStrictEqual(await told(), ['storage 1']);
      await pool.query('DELETE FROM alerts_told');
      // Made up before, so that the real one would be taken for known.
      await say([{ ...problem('disk-low'), since: 1 }]);
      await bring([]).expect(204);
      await pool.query('DELETE FROM provider_storage');
      assert.deepStrictEqual(await told(), ['storage 1']);
      await bring(list([problem('disk-low')])).expect(204);
      assert.deepStrictEqual(await told(), ['storage 1'], 'the real one is news');
      await pool.query('DELETE FROM alerts_told');
      await say([problem('disk-low', 'notice')]);
      assert.deepStrictEqual(await told(), ['storage 1'], 'nor that it is less');
      await pool.query('DELETE FROM alerts_told');
      await say([problem('disk-low')]);
      await pool.query('UPDATE nodes SET is_quarantined = TRUE WHERE id = $1', [nas.id]);
      assert.deepStrictEqual(await told(), ['storage 1'], 'one whose word raises no alert hides none');
    });

    it('tells when NeroFS is silent, and when nothing at all is heard', async () => {
      await bring(list([])).expect(204);
      await later('server', '6 minutes');
      assert.strictEqual((await read()).body.servers[0].state, 'unheard', 'its program is new');
      await pool.query("UPDATE space_providers SET storage_resumed_at = NOW() - INTERVAL '6 minutes'");
      assert.strictEqual((await read()).body.servers[0].state, 'silent');
      assert.deepStrictEqual(await told({ settled: false }), []);
      assert.deepStrictEqual(await told(), ['silent-storage 1']);
      await pool.query('DELETE FROM alerts_told');

      await later('program', '14 minutes');
      assert.deepStrictEqual(await told(), []);
      assert.strictEqual((await read()).body.servers[0].state, 'unheard');
      await later('program', '16 minutes');
      assert.deepStrictEqual(await told({ settled: false }), []);
      assert.deepStrictEqual(await told(), ['silent-files 1']);

      // Back together after a power cut: the time of NeroFS starts anew.
      await bring([]).expect(204);
      assert.deepStrictEqual(await told(), []);
      assert.strictEqual((await pool.query('SELECT 1 FROM alerts_told WHERE ended_at IS NULL')).rowCount, 0);

      // It said that it stops: two hours for both.
      await bring(list([], { ends: 'stopped' })).expect(204);
      await pool.query('DELETE FROM alerts_told');
      await later('program', '30 minutes');
      await later('server', '30 minutes');
      assert.deepStrictEqual(await told(), []);
      await later('server', '121 minutes');
      assert.deepStrictEqual(await told(), ['silent-files 1']);
    });

    it('one that only brings alerts gives no space, and one for spaces only is never silent', async () => {
      const mine = () => request(app).get('/api/spaces/mine').set('Authorization', `Bearer ${as.member}`);
      const ask = () =>
        request(app)
          .post('/api/spaces')
          .set('Authorization', `Bearer ${as.member}`)
          .send({ provider_id: provider, name: 'anna', size_gib: 1 });
      assert.strictEqual((await mine()).body.providers.length, 1);
      await pool.query("UPDATE space_providers SET last_seen_at = NOW() - INTERVAL '1 day'");
      assert.deepStrictEqual(await told(), []);

      await bring([], { spaces: false }).expect(204);
      assert.deepStrictEqual((await mine()).body.providers, []);
      await ask().expect(404);
      await bring([]).expect(204);
      await ask().expect(201);
    });
  });
});
