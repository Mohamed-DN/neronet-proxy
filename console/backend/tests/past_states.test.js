// The map of yesterday (ADR 0094): GET /api/stats/past sends the changes of state of the devices the reader may see,
// and the times nobody measured.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { createApp } = require('../server');
const MetricsCollector = require('../services/MetricsCollector');
const { seedHiddenTier, tokens, NODES, USERS, ORG_B, HIDDEN_COMPARTMENT } = require('./helpers/hiddenTier');
const { openHidden } = require('./helpers/consoleSession');

describe('GET /api/stats/past', () => {
  let db;
  let app;
  let auth;
  // A whole minute two hours ago; every time in these tests is in minutes after it.
  let start;
  const at = (minute) => new Date((start + minute * 60) * 1000).toISOString();
  const get = (query, actor = 'owner') =>
    request(app).get('/api/stats/past').query(query).set('Authorization', `Bearer ${auth[actor]}`);
  const past = async (actor, from = 0, to = 10, more = {}) => {
    const response = await get({ from: at(from), to: at(to), ...more }, actor);
    assert.equal(response.status, 200, response.text);
    const minutes = (time) => Math.round((time - start) / 60);
    return {
      headers: response.headers,
      gaps: response.body.gaps.map((gap) => gap.map(minutes)),
      devices: Object.fromEntries(
        response.body.devices.map(({ id, states }) => [id, states.map(([time, state]) => `${minutes(time)} ${state}`)])
      )
    };
  };
  /** One sample a minute for `node`; each letter is a minute: + on, - off, x blocked, a space is no sample. */
  const sample = async (node, line, { org = node.org, user = node.user, hidden = false, handshake = null } = {}) => {
    for (const [minute, sign] of [...line].entries()) {
      if (sign === ' ') continue;
      await db.pool.query(
        `INSERT INTO node_metric_samples (sampled_at, node_id, organization_id, user_id, is_hidden, is_live,
           is_quarantined, rx_bytes, tx_bytes, handshake_live) VALUES ($1,$2,$3,$4,$5,$6,$7,0,0,$8)`,
        [
          at(minute),
          node.id,
          org,
          user,
          hidden,
          sign === '+' && handshake === null,
          sign === 'x',
          handshake === null ? null : ({ '+': true, '-': false }[sign] ?? null)
        ]
      );
    }
  };

  before(async () => {
    db = await setupTestDatabase();
    app = createApp();
    await db.pool.query('DELETE FROM nodes');
    await seedHiddenTier(db.pool);
    auth = await tokens();
    const { rows } = await db.pool.query('SELECT EXTRACT(EPOCH FROM NOW())::int AS now');
    start = Math.floor(rows[0].now / 60) * 60 - 7200;
  });
  after(async () => {
    if (db) await db.cleanup();
  });
  beforeEach(() => db.pool.query('DELETE FROM node_metric_samples'));

  it('sends the state at the start and then only the changes', async () => {
    await sample(NODES.v1, '+++--xx+++');
    await sample(NODES.v2, '++++++++++');
    const { devices, gaps, headers } = await past('owner');
    assert.deepEqual(devices, { [NODES.v1.id]: ['0 on', '3 off', '5 blocked', '7 on'], [NODES.v2.id]: ['0 on'] });
    assert.deepEqual(gaps, []);
    assert.equal(headers['cache-control'], 'no-store');
  });

  it('knows a change at the first minute of the window from the sample before it', async () => {
    await sample(NODES.v1, '+++--');
    assert.deepEqual((await past('owner', 3, 5)).devices, { [NODES.v1.id]: ['3 off'] });
    // Half a minute earlier the last sample is still the one that said connected, and the change lies in the window.
    const response = await get({ from: new Date((start + 150) * 1000).toISOString(), to: at(5) });
    assert.deepEqual(
      response.body.devices[0].states.map(([time, state]) => [time - start, state]),
      [
        [150, 'on'],
        [180, 'off']
      ]
    );
  });

  it('shows each role what it may see today: the organization, the own devices, everything', async () => {
    for (const node of Object.values(NODES)) await sample(node, '++', { hidden: node === NODES.h1 });
    const ids = async (actor, more) => Object.keys((await past(actor, 0, 2, more)).devices).sort();
    const both = [NODES.v1.id, NODES.v2.id];
    for (const actor of ['owner', 'admin', 'netadmin', 'auditor']) assert.deepEqual(await ids(actor), both, actor);
    assert.deepEqual(await ids('member'), [NODES.v2.id]);
    assert.deepEqual(await ids('ownerB'), [NODES.b1.id]);
    assert.deepEqual(await ids('superAdmin'), [NODES.b1.id, ...both]);
    assert.deepEqual(await ids('superAdmin', { org_id: ORG_B }), [NODES.b1.id]);
    assert.deepEqual(await ids('owner', { org_id: ORG_B }), both);
    assert.deepEqual(await ids('rootOwner'), [NODES.h1.id, ...both]);
    assert.equal(
      (
        await request(app)
          .get('/api/stats/past')
          .query({ from: at(0), to: at(2) })
      ).status,
      401
    );
  });

  it('keeps back what was sampled while hidden, also after the sub-network is shown', async () => {
    await sample(NODES.v1, '++++');
    await sample(NODES.h1, '+-', { hidden: true });
    await sample(NODES.h1, '  +-');
    await db.pool.query('UPDATE compartments SET is_hidden=FALSE WHERE id=$1', [HIDDEN_COMPARTMENT]);
    try {
      // The same answer as for a device that was added at that minute.
      assert.deepEqual((await past('owner', 0, 4)).devices[NODES.h1.id], ['0 absent', '2 on', '3 off']);
      // A shown group is open to no password: the minutes it was hidden are absent for every session.
      assert.deepEqual((await past('rootOwner', 0, 4)).devices[NODES.h1.id], ['0 absent', '2 on', '3 off']);
    } finally {
      await db.pool.query('UPDATE compartments SET is_hidden=TRUE WHERE id=$1', [HIDDEN_COMPARTMENT]);
    }
    assert.equal((await past('owner', 0, 4)).devices[NODES.h1.id], undefined);
    // Hidden again, it is opened for whoever should read it, and they have all of it.
    await openHidden(USERS.rootOwner.id);
    assert.deepEqual((await past('rootOwner', 0, 4)).devices[NODES.h1.id], ['0 on', '1 off', '2 on', '3 off']);
  });

  it('leaves the time of a device with another organization or person where it was', async () => {
    await sample(NODES.v1, '++++');
    await sample(NODES.v2, '+-  ', { org: ORG_B, user: NODES.b1.user });
    await sample(NODES.v2, '  +-');
    assert.deepEqual((await past('owner', 0, 4)).devices[NODES.v2.id], ['0 absent', '2 on', '3 off']);
    assert.deepEqual((await past('member', 0, 4)).devices[NODES.v2.id], ['0 absent', '2 on', '3 off']);
    assert.equal((await past('ownerB', 0, 4)).devices[NODES.v2.id], undefined);
  });

  it('says when a device was away for a while', async () => {
    await sample(NODES.v1, '++++++');
    await sample(NODES.v2, '++  ++');
    assert.deepEqual((await past('owner', 0, 6)).devices[NODES.v2.id], ['0 on', '2 absent', '4 on']);
    await db.pool.query('DELETE FROM node_metric_samples WHERE node_id=$1 AND sampled_at>=$2', [NODES.v2.id, at(4)]);
    assert.deepEqual((await past('owner', 0, 6)).devices[NODES.v2.id], ['0 on', '2 absent']);
  });

  it('names the times without any sample instead of calling the devices off', async () => {
    await sample(NODES.v1, '  ++   -- ');
    const { gaps, devices } = await past('owner');
    assert.deepEqual(gaps, [
      [0, 2],
      [4, 7],
      [9, 10]
    ]);
    assert.deepEqual(devices[NODES.v1.id], ['0 on', '7 off']);
  });

  it('is one gap where nothing was measured, and never one in the time to come', async () => {
    assert.deepEqual(await past('owner').then(({ gaps, devices }) => ({ gaps, devices })), {
      gaps: [[0, 10]],
      devices: {}
    });
    const { body } = await get({ from: at(0), to: at(1440) });
    assert.deepEqual(body.gaps, [[start, body.now]]);
    assert.deepEqual((await get({ from: at(200), to: at(210) })).body.gaps, []);
  });

  it('does not call a late sample a gap', async () => {
    await sample(NODES.v1, '+++');
    await db.pool.query(
      "UPDATE node_metric_samples SET sampled_at=sampled_at+interval '25 seconds' WHERE sampled_at=$1",
      [at(1)]
    );
    assert.deepEqual((await past('owner', 0, 3)).gaps, []);
  });

  it('refuses a window that is too long, turned round or not a time', async () => {
    const day = { from: '2026-10-24T22:00Z', to: '2026-10-25T23:00Z' };
    assert.equal((await get(day)).status, 200);
    for (const query of [
      {},
      { from: at(0) },
      { ...day, to: '2026-10-25T23:01Z' },
      { from: at(5), to: at(5) },
      { from: at(5), to: at(4) },
      { from: 'yesterday', to: at(4) },
      { from: '2026-13-01T00:00Z', to: at(4) },
      { from: [at(0), at(1)], to: at(4) },
      { from: at(0), to: '2026-10-25T23:00:00+02:00' }
    ]) {
      assert.equal((await get(query)).status, 400, JSON.stringify(query));
    }
  });

  describe('turned off on the Privacy page', () => {
    const show = (on) =>
      request(app)
        .put('/api/privacy')
        .set('Authorization', `Bearer ${auth.superAdmin}`)
        .send({ history_days: null, record_addresses: true, show_past: on });
    const reset = () => db.pool.query('UPDATE privacy_settings SET show_past = TRUE, past_since = NULL');
    after(reset);

    it('is refused to everybody, whoever turned it off included', async () => {
      await sample(NODES.v1, '++++');
      assert.equal((await show(false)).status, 200);
      for (const actor of ['owner', 'member', 'superAdmin']) {
        const response = await get({ from: at(0), to: at(4) }, actor);
        assert.deepEqual([response.status, response.body.code, response.body.devices], [403, 'past_off', undefined]);
      }
    });

    it('shows, once turned on again, nothing of the time before', async () => {
      await reset();
      await sample(NODES.v1, '++--++');
      await show(false);
      await show(true);
      const none = await past('owner', 0, 6);
      assert.deepEqual([none.devices, none.gaps], [{}, [[0, 6]]]);
      // As if that had been at the third minute: the change just before it stays unknown.
      await db.pool.query('UPDATE privacy_settings SET past_since = $1', [
        new Date((start + 150) * 1000).toISOString()
      ]);
      assert.deepEqual((await past('owner', 0, 6)).gaps, [[0, 3]]);
      assert.deepEqual((await past('owner', 3, 6)).devices, { [NODES.v1.id]: ['3 off', '4 on'] });
      // Saving something else, or the same again, does not hide more.
      await show(true);
      assert.deepEqual((await past('owner', 3, 6)).devices, { [NODES.v1.id]: ['3 off', '4 on'] });
    });
  });

  describe('a device with a store WireGuard app', () => {
    const phone = NODES.v2;
    before(() => db.pool.query("UPDATE nodes SET device_kind='profile' WHERE id=$1", [phone.id]));
    after(() => db.pool.query("UPDATE nodes SET device_kind='mesh', last_handshake_at=NULL WHERE id=$1", [phone.id]));

    it('is not measured in samples from before the column, and never called off by them', async () => {
      await sample(phone, '--');
      await sample(phone, '  +-', { handshake: true });
      assert.deepEqual((await past('member', 0, 4)).devices[phone.id], ['0 unmeasured', '2 on', '3 off']);
    });

    it('is sampled by its last handshake, and is_live stays what it was', async () => {
      const collected = async (age) => {
        await db.pool.query('DELETE FROM node_metric_samples');
        await db.pool.query('UPDATE nodes SET last_handshake_at=NOW()-$2::interval WHERE id=$1', [phone.id, age]);
        await db.pool.query('UPDATE nodes SET last_heartbeat=NOW() WHERE id=$1', [NODES.v1.id]);
        await MetricsCollector.collectOnce();
        const { rows } = await db.pool.query(
          'SELECT node_id, is_live, handshake_live FROM node_metric_samples WHERE node_id = ANY($1) ORDER BY node_id',
          [[NODES.v1.id, phone.id]]
        );
        assert.deepEqual([rows[0].is_live, rows[0].handshake_live], [true, null]);
        assert.equal(rows[1].is_live, false);
        return rows[1].handshake_live;
      };
      assert.equal(await collected('20 seconds'), true);
      assert.equal(await collected('4 minutes'), false);
      assert.equal(await collected(null), null);
      await db.pool.query('UPDATE privacy_settings SET show_past = FALSE');
      assert.equal(await collected('20 seconds'), null);
      await db.pool.query('UPDATE privacy_settings SET show_past = TRUE');
    });
  });
});
