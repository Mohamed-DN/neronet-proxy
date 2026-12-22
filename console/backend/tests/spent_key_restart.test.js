// A server added from the console keeps its registration key in its environment, so every
// restart presents a single-use key that is already spent. It used to be refused with 401,
// and the server left the network for good at its first restart.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { createOrgFixture } = require('./helpers/orgFixture');
const { nodeKey, register } = require('./helpers/nodeEnrolment');
const { settleAuditWrites } = require('../utils/audit');
const { createApp } = require('../server');

describe('a node that restarts with its spent registration key', () => {
  let dbHelper;
  let pool;
  let app;
  let fx;

  before(async () => {
    dbHelper = await setupTestDatabase();
    pool = dbHelper.pool;
    app = createApp();
    fx = await createOrgFixture(pool);
  });

  after(async () => {
    await settleAuditWrites();
    if (dbHelper) await dbHelper.cleanup();
  });

  const newKey = async () => {
    const res = await request(app)
      .post('/api/preauth-keys')
      .set({ Authorization: `Bearer ${fx.tokens.adminA}` })
      .send({ device_name: 'Backup server' });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body;
  };
  const join = (public_key_hex, preauth_key) => register(app, { public_key_hex, preauth_key, capability: {} });
  const nodeRow = async (id) =>
    (await pool.query('SELECT name, user_id, organization_id, overlay_ipv4 FROM nodes WHERE id = $1', [id])).rows[0];

  it('comes back as the same device, and the key is not used twice', async () => {
    const key = await newKey();
    const identity = nodeKey();
    const first = await join(identity, key.secret);
    assert.strictEqual(first.status, 200, JSON.stringify(first.body));
    const before = await nodeRow(first.body.assigned_node_id);

    const again = await join(identity, key.secret);
    assert.strictEqual(again.status, 200, JSON.stringify(again.body));
    assert.strictEqual(again.body.assigned_node_id, first.body.assigned_node_id);
    assert.deepStrictEqual(await nodeRow(first.body.assigned_node_id), before);
    const { rows } = await pool.query('SELECT used_count FROM preauth_keys WHERE id = $1', [key.id]);
    assert.strictEqual(Number(rows[0].used_count), 1);
  });

  it('comes back after the key has expired', async () => {
    const key = await newKey();
    const identity = nodeKey();
    assert.strictEqual((await join(identity, key.secret)).status, 200);
    await pool.query("UPDATE preauth_keys SET expires_at = NOW() - INTERVAL '1 hour' WHERE id = $1", [key.id]);
    assert.strictEqual((await join(identity, key.secret)).status, 200);
  });

  it('comes back after the key has been revoked, which lets nobody new in', async () => {
    const key = await newKey();
    const identity = nodeKey();
    assert.strictEqual((await join(identity, key.secret)).status, 200);
    await pool.query('UPDATE preauth_keys SET revoked_at = NOW() WHERE id = $1', [key.id]);
    assert.strictEqual((await join(identity, key.secret)).status, 200);
    assert.strictEqual((await join(nodeKey(), key.secret)).status, 401);
  });

  it('a spent key still lets no new device in', async () => {
    const key = await newKey();
    assert.strictEqual((await join(nodeKey(), key.secret)).status, 200);
    const stranger = await join(nodeKey(), key.secret);
    assert.strictEqual(stranger.status, 401);
    assert.match(stranger.body.error, /already been consumed/);
  });

  it('a revoked device does not come back with it', async () => {
    const key = await newKey();
    const identity = nodeKey();
    const first = await join(identity, key.secret);
    const revoked = await request(app)
      .post(`/api/nodes/${first.body.assigned_node_id}/revoke`)
      .set({ Authorization: `Bearer ${fx.tokens.adminA}` })
      .send({ reason: 'test' });
    assert.strictEqual(revoked.status, 200, JSON.stringify(revoked.body));
    assert.strictEqual((await join(identity, key.secret)).status, 403);
  });
});
