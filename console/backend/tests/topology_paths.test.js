// The network map says whether two devices reach each other directly or through a relay. The
// devices report it on their heartbeats; only the present state is kept, and no address.
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { nodeKey, register } = require('./helpers/nodeEnrolment');
const { createApp } = require('../server');
const PeerPaths = require('../services/PeerPaths');

const ORG = 'org-paths';

describe('how devices reach each other, on the network map', () => {
  let db;
  let app;
  let admin;
  let a;
  let b;

  async function enrol() {
    const res = await register(app, { public_key_hex: nodeKey(), role: 'CLIENT_ORIGIN', endpoints: [] });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const id = res.body.assigned_node_id;
    await db.pool.query('UPDATE nodes SET organization_id = $1 WHERE id = $2', [ORG, id]);
    return { id, credential: res.body.credential };
  }

  const via = (peer, transport, relay, state = 'observed') => ({
    peer_id: peer.id,
    last_handshake_unix: Math.floor(Date.now() / 1000),
    transport,
    ...(relay ? { relay_id: relay } : {}),
    wg_rx_bytes: '4096',
    wg_tx_bytes: '8192',
    observed_at_unix: Math.floor(Date.now() / 1000),
    state,
    rtt_ms: null
  });

  const beat = async (node, paths, credential = node.credential) =>
    (
      await request(app)
        .post('/v4/control/heartbeat')
        .set({ Authorization: `Bearer ${credential}` })
        .send({ node_id: node.id, peer_paths: paths })
    ).status;

  async function link() {
    const res = await request(app)
      .get(`/api/stats/topology?org_id=${ORG}`)
      .set({ Authorization: `Bearer ${admin}` });
    assert.equal(res.status, 200);
    assert.equal(res.body.links.length, 1);
    const { transport, transport_relay_id: relay } = res.body.links[0];
    return [transport, relay];
  }

  before(async () => {
    db = await setupTestDatabase();
    app = createApp();
    await db.pool.query(
      `INSERT INTO organizations (id, name, slug, default_policy) VALUES ($1, 'paths', 'paths', 'open') ON CONFLICT (id) DO NOTHING`,
      [ORG]
    );
    const { rows } = await db.pool.query("SELECT id FROM users WHERE role='super-admin' LIMIT 1");
    admin = await issueConsoleTestToken({ id: rows[0].id, sub: rows[0].id, role: 'super-admin' });
    a = await enrol();
    b = await enrol();
  });

  after(async () => {
    if (db) await db.cleanup();
  });

  it('is not known until a device has said it, then follows the last report', async () => {
    assert.deepEqual(await link(), [null, null]);
    assert.equal(await beat(a, [via(b, 'udp')]), 200);
    assert.deepEqual(await link(), ['direct', null]);
    assert.equal(await beat(b, [via(a, 'derp', 'relay-eu')]), 200);
    assert.deepEqual(await link(), ['relayed', 'relay-eu'], 'one direction over a relay is not a direct path');
    assert.equal(await beat(b, [via(a, 'udp')]), 200);
    assert.deepEqual(await link(), ['direct', null]);
  });

  it('goes back to not known when the devices no longer see traffic on the path', async () => {
    assert.equal(await beat(a, [via(b, 'udp', null, 'stale')]), 200);
    assert.equal(await beat(b, []), 200);
    assert.deepEqual(await link(), [null, null]);
  });

  it('does not take the word of another device', async () => {
    assert.notEqual(await beat(a, [via(b, 'udp')], b.credential), 200);
    assert.deepEqual(await link(), [null, null]);
  });

  it('keeps nothing but the peer and the relay', () => {
    assert.deepEqual({ ...PeerPaths.current([{ ...via(b, 'udp'), endpoint: '203.0.113.7:4500' }]) }, { [b.id]: '' });
    assert.deepEqual({ ...PeerPaths.current([via(b, 'derp', '203.0.113.7:4500')]) }, {}, 'a relay is named by its id');
  });
});
