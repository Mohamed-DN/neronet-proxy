const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const request = require('supertest');

const REGISTRATION_TOKEN = crypto.randomBytes(24).toString('hex');
process.env.SOVEREIGN_REGISTRATION_TOKEN = REGISTRATION_TOKEN;
process.env.SOVEREIGN_CHANGES_HOLD_MS = '1500';

const { setupTestDatabase } = require('./helpers/db');
const { createApp } = require('../server');
const ChangeWatch = require('../services/ChangeWatch');
const NetmapService = require('../services/NetmapService');
const RevocationEngine = require('../services/RevocationEngine');
const { nodeKey, register } = require('./helpers/nodeEnrolment');

describe('Changes are announced to waiting nodes', () => {
  let app, db;
  const nodes = [];
  const wait = (credential, seen) =>
    request(app)
      .post('/v4/control/changes')
      .set('Authorization', `Bearer ${credential}`)
      .send({ netmap_version: seen })
      .then((res) => ({ status: res.status, body: res.body, at: Date.now() }));
  const held = async (count) => {
    while (ChangeWatch.waitingCount() < count) await new Promise((r) => setTimeout(r, 10));
  };

  before(async () => {
    db = await setupTestDatabase();
    app = createApp();
    for (let i = 0; i < 2; i++) {
      const key = nodeKey();
      const body = { public_key_hex: key, role: 'CLIENT_ORIGIN', endpoints: [], capability: { country_code: 'IT' } };
      const res = await register(app, body, { token: REGISTRATION_TOKEN });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      nodes.push({ id: res.body.assigned_node_id, credential: res.body.credential });
    }
  });
  after(() => db.cleanup());

  it('answers at once when the node has not seen the current version', async () => {
    const version = await NetmapService.getVersion();
    const begin = Date.now();
    const res = await wait(nodes[0].credential, 0);
    assert.deepStrictEqual([res.status, res.body], [200, { netmap_version: version }]);
    assert.ok(res.at - begin < 1000);
  });

  it('holds the request until a key is revoked, and tells every node within a second', async () => {
    const seen = await NetmapService.getVersion();
    const waits = nodes.map((n) => wait(n.credential, seen));
    await held(2);
    const begin = Date.now();
    await RevocationEngine.revokeNodeKeys([nodes[1].id], { reason: 'quarantine:test' });
    for (const res of await Promise.all(waits)) {
      assert.strictEqual(res.status, 200);
      assert.ok(res.body.netmap_version > seen);
      assert.ok(res.at - begin < 1000, `${res.at - begin} ms`);
    }
    await RevocationEngine.liftQuarantineRevocation(nodes[1].id);
  });

  it('answers with the same version when the hold ends, and stops reading once nobody waits', async () => {
    const seen = await NetmapService.getVersion();
    assert.deepStrictEqual((await wait(nodes[0].credential, seen)).body, { netmap_version: seen });
    assert.strictEqual(ChangeWatch.waitingCount(), 0);
  });

  it('keeps one wait for each node', async () => {
    const seen = await NetmapService.getVersion();
    const first = wait(nodes[0].credential, seen);
    await held(1);
    const begin = Date.now();
    const second = wait(nodes[0].credential, seen);
    assert.ok((await first).at - begin < 1000, 'the first wait ended when the second came');
    assert.strictEqual(ChangeWatch.waitingCount(), 1);
    await second;
  });

  it('refuses a caller that is not a node, and a version that is not a number', async () => {
    assert.strictEqual((await wait('nonsense', 0)).status, 401);
    assert.ok([401, 403].includes((await wait(REGISTRATION_TOKEN, 0)).status));
    for (const bad of [undefined, null, '5', -1, 1.5]) {
      assert.strictEqual((await wait(nodes[0].credential, bad)).status, 400, String(bad));
    }
  });
});
