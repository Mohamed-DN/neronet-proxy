const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const request = require('supertest');

const REGISTRATION_TOKEN = crypto.randomBytes(24).toString('hex');
process.env.SOVEREIGN_REGISTRATION_TOKEN = REGISTRATION_TOKEN;
process.env.SOVEREIGN_CHANGES_HOLD_MS = '1500';
process.env.SOVEREIGN_NETMAP_WAIT_MS = '1000';

const { setupTestDatabase } = require('./helpers/db');
const { createApp } = require('../server');
const ChangeWatch = require('../services/ChangeWatch');
const DeviceAdmission = require('../services/DeviceAdmission');
const PreAuthKeyService = require('../services/PreAuthKeyService');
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

  it('tells waiting nodes at once that a device was approved, and that its key expired', async () => {
    const { secret } = await PreAuthKeyService.createPreAuthKey({ ownerId: 'usr-admin' });
    const key = nodeKey();
    const body = { public_key_hex: key, role: 'CLIENT_ORIGIN', endpoints: [], capability: {}, preauth_key: secret };
    const joined = await register(app, body);
    assert.strictEqual(joined.status, 200, JSON.stringify(joined.body));
    const id = joined.body.assigned_node_id;
    const hold = async () =>
      (await db.pool.query('SELECT admission_hold FROM nodes WHERE id = $1', [id])).rows[0].admission_hold;
    assert.strictEqual(await hold(), 'pending_approval');

    const told = async (what, act) => {
      const seen = await NetmapService.getVersion();
      const waiter = wait(nodes[0].credential, seen);
      await held(1);
      const begin = Date.now();
      await act();
      const res = await waiter;
      assert.ok(res.body.netmap_version > seen, what);
      assert.ok(res.at - begin < 1000, `${what}: ${res.at - begin} ms`);
    };
    await told('approval', () => DeviceAdmission.decide(id, 'approve', { id: 'usr-admin', username: 'admin' }, null));
    await db.pool.query(
      "UPDATE nodes SET key_expires_at = NOW() - INTERVAL '1 minute', key_auto_renew = FALSE WHERE id = $1",
      [id]
    );
    await told('expiry', () => DeviceAdmission.sweepExpired());
    assert.strictEqual(await hold(), 'key_expired');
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
    const ended = await first;
    assert.ok(ended.at - begin < 1000, 'the first wait ended when the second came');
    assert.strictEqual(ended.status, 503, 'and does not read as "nothing changed"');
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

  it('tells a large mesh in turns', async () => {
    const seen = await NetmapService.getVersion();
    const count = ChangeWatch.PER_STEP * 2 + 5;
    const begin = Date.now();
    const answers = Array.from({ length: count }, (_, i) =>
      ChangeWatch.next(`many-${i}`, seen).then((version) => ({ version, at: Date.now() - begin }))
    );
    await NetmapService.bumpVersion();
    const told = (await Promise.all(answers)).sort((a, b) => a.at - b.at);
    assert.ok(told.every(({ version }) => version > seen));
    assert.ok(told[ChangeWatch.PER_STEP].at - told[ChangeWatch.PER_STEP - 1].at >= ChangeWatch.STEP_MS / 2);
    assert.ok(told[count - 1].at < 5 * ChangeWatch.STEP_MS, `${told[count - 1].at} ms`);
  });

  it('builds many netmaps at once without running out of connections', async () => {
    const built = await Promise.all(Array.from({ length: 200 }, () => NetmapService.buildNetmap(nodes[0].id)));
    assert.ok(built.every((netmap) => netmap.version === built[0].version));
    await assert.rejects(NetmapService.buildNetmap({ not: 'an id' }).then((netmap) => assert.ok(netmap)));
    assert.ok(await NetmapService.buildNetmap(nodes[0].id), 'a failed build gives its place back');
  });

  it('refuses builds that would come too late, forgets callers that left, and recovers', async () => {
    const id = nodes[0].id;
    const leave = [];
    const asked = Array.from({ length: 2000 }, (_, i) =>
      NetmapService.buildNetmap(id, i % 2 ? (end) => leave.push(end) : null).then(
        () => 'built',
        (err) => err.status
      )
    );
    const inLine = NetmapService.buildsWaiting();
    assert.ok(inLine > 0 && inLine < 1996, `${inLine} in line`);
    leave.forEach((end) => end());
    assert.ok(NetmapService.buildsWaiting() < inLine, 'those who left are out of the line');
    const results = await Promise.all(asked);
    assert.deepStrictEqual([...new Set(results)].sort(), [503, 'built'].sort());
    assert.strictEqual(NetmapService.buildsWaiting(), 0);
    assert.ok(await NetmapService.buildNetmap(id));
  });

  it('ends the waits when the server stops, and takes no new one', async () => {
    const seen = await NetmapService.getVersion();
    const held1 = wait(nodes[0].credential, seen);
    await held(1);
    ChangeWatch.stop();
    assert.strictEqual((await held1).status, 503);
    const begin = Date.now();
    assert.strictEqual((await wait(nodes[0].credential, seen)).status, 503);
    assert.ok(Date.now() - begin < 1000);
  });
});
