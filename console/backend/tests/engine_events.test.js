// What the peering and risk engines tell the console reaches the event stream as the event itself,
// not as the name of the channel.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { setupTestDatabase } = require('./helpers/db');
const valkey = require('../db/valkey');
const RiskEngine = require('../services/RiskEngine');
const PeeringEngine = require('../services/PeeringEngine');

describe('Events of the peering and risk engines', () => {
  let dbHelper;
  const heard = [];

  const until = async (what, ok) => {
    for (let i = 0; i < 300; i++) {
      if (await ok()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(`not within 3 s: ${what}`);
  };
  const published = (type) =>
    until(`${type} on the stream`, () => heard.some((e) => e && e.event_type === type)).then(() =>
      heard.find((e) => e && e.event_type === type)
    );

  before(async () => {
    dbHelper = await setupTestDatabase();
    valkey.subscribeTopologyEvents((event) => heard.push(event));
    await until('subscribed', async () => {
      await valkey.publishTopologyEvent({ type: 'probe' });
      return heard.length > 0;
    });
  });

  after(async () => {
    await valkey.closeValkey();
    if (dbHelper) await dbHelper.cleanup();
  });

  it('publishes a quarantine and its attestation', async () => {
    await dbHelper.pool.query(
      `INSERT INTO nodes (id, name, public_key, overlay_ipv4, overlay_ipv6, role, organization_id, user_id)
       VALUES ('node-ev', 'ev', 'key-ev', '100.64.9.9', 'fd00::909', 'CLIENT_ORIGIN', 'org-default', (SELECT id FROM users LIMIT 1))`
    );
    const now = Date.now() / 1000;
    await RiskEngine.ingestTelemetry('node-ev', { latitude: 38.9, longitude: -77, timestamp_epoch: now });
    await RiskEngine.ingestTelemetry('node-ev', { latitude: 51.5, longitude: -0.1, timestamp_epoch: now + 600 });
    await RiskEngine.ingestTelemetry('node-ev', {
      latitude: -33.9,
      longitude: 151.2,
      rtt_ms: 450,
      jitter_ms: 35,
      timestamp_epoch: now + 610
    });
    assert.strictEqual((await published('NODE_QUARANTINED')).payload.node_id, 'node-ev');

    await RiskEngine.attestNode('node-ev', { id: 'usr-test', username: 'tester' });
    assert.strictEqual((await published('NODE_ATTESTED')).payload.node_id, 'node-ev');
    assert.ok(!heard.includes('neronet:topology:events'));
  });

  it('publishes a peering agreement and its end', async () => {
    const token = await PeeringEngine.createPeeringRequest({
      initiator_endpoint: 'https://peer.example.com',
      shared_subnets: ['10.20.0.0/24'],
      scope_mode: 'SPECIFIC_SUBNETS',
      actor: { id: 'usr-admin', username: 'admin' }
    });
    const peering = token.peering_token || token;
    await PeeringEngine.acceptPeeringAgreement(
      peering,
      { id: 'usr-admin', username: 'admin' },
      PeeringEngine.publicKeyFingerprint(peering.initiator_public_key)
    );
    const made = await published('PEERING_ESTABLISHED');
    await PeeringEngine.revokePeeringAgreement(made.payload.peering_id, { id: 'usr-admin', username: 'admin' });
    assert.strictEqual((await published('PEERING_REVOKED')).payload.peering_id, made.payload.peering_id);
  });
});
