// Events about a device in a hidden compartment reach only a session its group is open to (ADR 0098).
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { seedHiddenTier, tokens, ORG_A, NODES } = require('./helpers/hiddenTier');
const valkey = require('../db/valkey');
const { createApp } = require('../server');
const { broadcastNodeEvent } = require('../services/TopologySync');
const { resolveAccessToken } = require('../services/SessionAuthority');
const RiskEngine = require('../services/RiskEngine');
const { isVisibleTo } = require('../ws/topologyServer');

describe('Topology events of hidden devices', () => {
  let dbHelper;
  let app;
  let sessions;
  const users = {};
  const heard = [];

  const until = async (what, ok) => {
    for (let i = 0; i < 300; i++) {
      if (await ok()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(`not within 3 s: ${what}`);
  };

  const typeOf = (e) => e.event || e.event_type;

  // The events `action` published, once one of each of these types is among them.
  async function eventsOf(types, action) {
    heard.length = 0;
    await action();
    await until(`${types} on the stream`, () => types.every((type) => heard.some((e) => typeOf(e) === type)));
    return heard.filter((e) => types.includes(typeOf(e)));
  }

  function onlyRootHears(events, root = users.rootOwner) {
    for (const event of events) {
      const what = JSON.stringify(event);
      for (const name of ['owner', 'netadmin', 'member', 'auditor', 'superAdmin']) {
        assert.strictEqual(isVisibleTo(users[name], event), false, `${name} hears ${what}`);
      }
      assert.strictEqual(isVisibleTo(root, event), true, `the root tier misses ${what}`);
    }
  }

  before(async () => {
    dbHelper = await setupTestDatabase();
    app = createApp();
    await seedHiddenTier(dbHelper.pool);
    sessions = await tokens();
    for (const [name, token] of Object.entries(sessions)) users[name] = (await resolveAccessToken(token)).user;
    assert.strictEqual(users.rootOwner.compartment_access, 'root');
    valkey.subscribeTopologyEvents((event) => heard.push(event));
    // Only what is heard once the connection is up went the way the events will go.
    await until('subscribed', async () => {
      const up = valkey.getValkeyClient()?.status === 'ready';
      heard.length = 0;
      await valkey.publishTopologyEvent({ type: 'probe' });
      await new Promise((resolve) => setTimeout(resolve, 20));
      return up && heard.length > 0;
    });
  });

  after(async () => {
    await valkey.closeValkey();
    if (dbHelper) await dbHelper.cleanup();
  });

  const about = (node) => ({ id: node.id, user_id: node.user, organization_id: node.org });

  it('keeps a change of a hidden device to the root tier, and no other', async () => {
    onlyRootHears(await eventsOf(['node:updated'], () => broadcastNodeEvent('node:updated', about(NODES.h1))));
    const [open] = await eventsOf(['node:updated'], () => broadcastNodeEvent('node:updated', about(NODES.v1)));
    assert.strictEqual(isVisibleTo(users.owner, open), true);
  });

  it('keeps a link to a hidden device to the root tier', async () => {
    const link = () =>
      request(app)
        .post('/api/stats/topology/link')
        .set('Authorization', `Bearer ${sessions.rootOwner}`)
        .send({ source_node_id: NODES.v1.id, target_node_id: NODES.h1.id, mode: 'direct' })
        .expect(200);
    onlyRootHears(await eventsOf(['TOPOLOGY_LINK_CONFIG_UPDATED'], link));
  });

  it('keeps what the risk engine tells about a hidden device to the root tier', async () => {
    const now = Date.now() / 1000;
    const id = NODES.h1.id;
    await RiskEngine.ingestTelemetry(id, { latitude: 38.9, longitude: -77, timestamp_epoch: now });
    await RiskEngine.ingestTelemetry(id, { latitude: 51.5, longitude: -0.1, timestamp_epoch: now + 600 });
    const quarantine = () =>
      RiskEngine.ingestTelemetry(id, {
        latitude: -33.9,
        longitude: 151.2,
        rtt_ms: 450,
        jitter_ms: 35,
        timestamp_epoch: now + 610
      });
    // An engine's own event may name no organisation: then only the platform hears it, at the root tier too.
    const platform = { ...users.superAdmin, sight: users.rootOwner.sight };
    onlyRootHears(await eventsOf(['NODE_QUARANTINED', 'node:quarantined'], quarantine), platform);
    const attest = () => RiskEngine.attestNode(id, users.rootOwner);
    onlyRootHears(await eventsOf(['NODE_ATTESTED', 'node:updated'], attest), platform);
  });

  it('keeps the removal of a hidden device to the root tier', async () => {
    assert.strictEqual(NODES.h1.org, ORG_A);
    const remove = () =>
      request(app).delete(`/api/nodes/${NODES.h1.id}`).set('Authorization', `Bearer ${sessions.rootOwner}`).expect(200);
    onlyRootHears(await eventsOf(['NODE_DELETE'], remove));
  });
});
