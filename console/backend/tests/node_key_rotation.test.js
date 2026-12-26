const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const request = require('supertest');

const FLEET_TOKEN = crypto.randomBytes(24).toString('hex');
process.env.SOVEREIGN_REGISTRATION_TOKEN = FLEET_TOKEN;

const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { createApp } = require('../server');
const { nodeKey, register, proveWith } = require('./helpers/nodeEnrolment');
const KeyRotation = require('../services/KeyRotation');

/** ADR 0046: a node replaces its key, keeps its id and address, and its old key is worth nothing afterwards. */
describe('Node key rotation', () => {
  let helper;
  let pool;
  let app;
  let adminToken;
  let memberToken;

  const body = (key, capabilities = ['derp-map-v2', KeyRotation.CAPABILITY]) => ({
    public_key_hex: key,
    role: 'CLIENT_ORIGIN',
    endpoints: [],
    client_version: '4.0.0',
    capability: { enabled: true, capabilities }
  });

  async function join(capabilities) {
    const key = nodeKey();
    const res = await register(app, body(key, capabilities), { token: FLEET_TOKEN });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return { id: res.body.assigned_node_id, key, credential: res.body.credential, ip: res.body.overlay_ipv4 };
  }

  const control = (path, node, sent = {}) =>
    request(app)
      .post(`/v4/control${path}`)
      .set('Authorization', `Bearer ${node.credential}`)
      .send({ node_id: node.id, ...sent });
  const beat = (node) => control('/heartbeat', node);

  /** The request a node sends to go from its key to `next`; `change` alters it. */
  async function rotation(node, next, change = {}) {
    const ch = (await request(app).post('/v4/control/challenge').send({})).body;
    return {
      new_public_key_hex: next,
      nonce: ch.nonce,
      old_proof: proveWith(ch, node.key, `rotate:${next}`),
      new_proof: proveWith(ch, next, `rotate:${node.key}`),
      ...change
    };
  }

  const row = async (id) => (await pool.query('SELECT * FROM nodes WHERE id = $1', [id])).rows[0];
  const ask = (node, token) =>
    request(app).post(`/api/nodes/${node.id}/rotate-key`).set('Authorization', `Bearer ${token}`);

  before(async () => {
    helper = await setupTestDatabase();
    pool = helper.pool;
    app = createApp();
    adminToken = await issueConsoleTestToken(
      { id: 'usr-admin', username: 'admin', role: 'super-admin' },
      { expiresIn: '15m' }
    );
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id)
       VALUES ('usr-rot', 'usr-rot', 'rot@example.test', 'x', 'user', 'org-default')`
    );
    memberToken = await issueConsoleTestToken(
      { id: 'usr-rot', username: 'usr-rot', role: 'user', organization_id: 'org-default' },
      { expiresIn: '15m' }
    );
  });

  after(async () => {
    if (helper) await helper.cleanup();
  });

  it('asks the node on request, and the node keeps its id and address with the new key', async () => {
    const peer = await join();
    const node = await join();
    assert.strictEqual((await beat(node)).body.rotate_key, undefined);
    assert.strictEqual((await ask(node, memberToken)).status, 404);
    const asked = await ask(node, adminToken);
    assert.strictEqual(asked.status, 202, JSON.stringify(asked.body));
    assert.strictEqual(asked.body.node.key_rotation_requested, true);
    assert.strictEqual((await beat(node)).body.rotate_key, true);

    await pool.query(
      `INSERT INTO own_devices (node_id, user_id, public_key_hex, by_administrator)
       SELECT $1, id, $2, FALSE FROM users ORDER BY id LIMIT 1`,
      [node.id, node.key]
    );
    const next = nodeKey();
    const res = await control('/rotate-key', node, await rotation(node, next));
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const own = await pool.query('SELECT public_key_hex FROM own_devices WHERE node_id = $1', [node.id]);
    assert.strictEqual(own.rows[0].public_key_hex, next, 'it showed both keys: its person need not say it again');
    assert.deepStrictEqual(res.body, { rotated: true, node_id: node.id });

    assert.strictEqual((await beat(node)).status, 401, 'the credential of the old identity must stop working');
    const back = await register(app, body(next));
    assert.strictEqual(back.status, 200, JSON.stringify(back.body));
    assert.strictEqual(back.body.assigned_node_id, node.id);
    assert.strictEqual(back.body.overlay_ipv4, node.ip);
    const renewed = { ...node, credential: back.body.credential };
    const beating = await beat(renewed);
    assert.strictEqual(beating.status, 200);
    assert.strictEqual(beating.body.rotate_key, undefined, 'one request, one rotation');
    assert.ok((await row(node.id)).key_rotated_at);

    const heard = await beat(peer);
    assert.ok(heard.body.revoked_keys.includes(node.key), 'peers must drop the old key');
    assert.ok(!heard.body.revoked_keys.includes(next));
  });

  it('refuses the old key for ever, and says why', async () => {
    const node = await join();
    assert.strictEqual((await control('/rotate-key', node, await rotation(node, nodeKey()))).status, 200);
    await pool.query('DELETE FROM revoked_keys');
    for (const options of [{}, { token: FLEET_TOKEN }]) {
      const res = await register(app, body(node.key), options);
      assert.strictEqual(res.status, 403);
      assert.strictEqual(res.body.code, 'key_rotated');
    }
    await pool.query('DELETE FROM nodes WHERE id = $1', [node.id]);
    assert.strictEqual((await register(app, body(node.key), { token: FLEET_TOKEN })).body.code, 'key_rotated');
  });

  it('needs the credential and both keys', async () => {
    const node = await join();
    const other = await join();
    const next = nodeKey();
    const wrong = nodeKey();
    const good = await rotation(node, next);
    const cases = {
      'old proof by another key': async () => ({ ...(await rotation({ key: wrong }, next)) }),
      'new proof missing the new key': async () => {
        const sent = await rotation(node, next);
        return { ...sent, new_proof: sent.old_proof };
      },
      'proofs for another new key': async () => ({ ...(await rotation(node, wrong)), new_public_key_hex: next }),
      'a nonce nobody issued': async () => ({ ...good, nonce: 'ab'.repeat(32) })
    };
    for (const [name, make] of Object.entries(cases)) {
      const res = await control('/rotate-key', node, await make());
      assert.strictEqual(res.status, 401, name);
      assert.strictEqual((await row(node.id)).public_key, node.key, name);
    }
    // Another node's credential, the fleet token, or none at all.
    assert.strictEqual((await control('/rotate-key', { ...other, id: node.id }, good)).status, 403);
    assert.strictEqual((await control('/rotate-key', { ...node, credential: FLEET_TOKEN }, good)).status, 401);
    assert.strictEqual(
      (
        await request(app)
          .post('/v4/control/rotate-key')
          .send({ node_id: node.id, ...good })
      ).status,
      401
    );
    // A proof made to register is no proof to rotate, and the good request is spent by its first use.
    assert.strictEqual((await control('/rotate-key', node, good)).status, 200);
    assert.strictEqual((await control('/rotate-key', node, good)).status, 401);
  });

  it('takes only a key nobody has or had', async () => {
    const node = await join();
    const other = await join();
    const old = node.key;
    const used = await control('/rotate-key', node, await rotation(node, other.key));
    assert.strictEqual(used.status, 409);
    assert.strictEqual(used.body.code, 'key_in_use');

    const second = nodeKey();
    await control('/rotate-key', node, await rotation(node, second));
    const back = await register(app, body(second));
    const now = { ...node, key: second, credential: back.body.credential };
    assert.strictEqual((await control('/rotate-key', now, await rotation(now, old))).body.code, 'key_in_use');
  });

  it('leaves profile gateways and devices that cannot rotate alone', async () => {
    const gateway = await join();
    await pool.query("UPDATE nodes SET profile_gateway_endpoint = 'gw.example.test:51820' WHERE id = $1", [gateway.id]);
    assert.strictEqual((await ask(gateway, adminToken)).body.code, 'profile_gateway_in_use');
    const res = await control('/rotate-key', gateway, await rotation(gateway, nodeKey()));
    assert.strictEqual(res.body.code, 'profile_gateway_in_use');

    const old = await join(['derp-map-v2']);
    assert.strictEqual((await ask(old, adminToken)).body.code, 'rotation_unsupported');
  });

  it('does not take a second key for a node because their ids are equal', async () => {
    const node = await join();
    // A key with the same first eight bytes cannot be made here, so the stored key is changed instead.
    await pool.query('UPDATE nodes SET public_key = $2 WHERE id = $1', [node.id, nodeKey()]);
    const res = await register(app, body(node.key), { token: FLEET_TOKEN });
    assert.strictEqual(res.status, 409, JSON.stringify(res.body));
    assert.strictEqual(res.body.credential, undefined);
  });

  it('asks by age only when the organisation says so, each node in its own part of the day', () => {
    const DAY = 86_400_000;
    const now = Date.UTC(2026, 11, 22);
    const node = {
      id: 'pk_a',
      node_capabilities: [KeyRotation.CAPABILITY],
      created_at: new Date(now - 100 * DAY),
      device_key_rotation_days: null
    };
    const asked = (n) => {
      const minutes = [];
      for (let m = 0; m < 1440; m++) if (KeyRotation.due(n, now + m * 60_000)) minutes.push(m);
      return minutes;
    };
    assert.strictEqual(asked(node).length, 0);
    const old = { ...node, created_at: new Date(now - 90 * DAY), device_key_rotation_days: 90 };
    assert.strictEqual(asked(old).length, 10);
    assert.notDeepStrictEqual(asked(old), asked({ ...old, id: 'pk_b' }));
    assert.strictEqual(asked({ ...old, key_rotated_at: new Date(now - 10 * DAY) }).length, 0);
    assert.strictEqual(asked({ ...old, node_capabilities: [] }).length, 0);
    // A day late, it is a device that is off at its hour; but not when the setting is what is new.
    const late = { ...old, created_at: new Date(now - 100 * DAY) };
    assert.strictEqual(asked(late).length, 1440);
    assert.strictEqual(asked({ ...late, device_key_rotation_since: new Date(now) }).length, 10);
  });

  it('remembers when the organisation chose an age', async () => {
    const org = async () =>
      (await pool.query("SELECT device_key_rotation_since AS since FROM organizations WHERE id = 'org-default'"))
        .rows[0].since;
    assert.strictEqual(await org(), null);
    const res = await request(app)
      .put('/api/organizations/org-default')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ device_key_rotation_days: 90 });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.ok(Date.now() - (await org()).getTime() < 60_000);
  });

  it('takes a key a node gave up from nobody, in either spelling', async () => {
    const node = await join();
    assert.strictEqual((await control('/rotate-key', node, await rotation(node, nodeKey()))).status, 200);
    await pool.query('DELETE FROM revoked_keys');
    for (const spelling of [node.key, node.key.toUpperCase(), Buffer.from(node.key, 'hex').toString('base64')]) {
      const res = await request(app)
        .post('/api/nodes')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: 'again', role: 'CLIENT_ORIGIN', public_key: spelling });
      assert.strictEqual(res.status, 409, JSON.stringify(res.body));
      const writes = pool.query('UPDATE nodes SET public_key = $2 WHERE id = $1', [node.id, spelling]);
      await assert.rejects(writes, { code: '23505' });
    }
    const profile = await request(app)
      .post('/api/devices/profile')
      .set('Authorization', `Bearer ${memberToken}`)
      .send({
        name: 'phone',
        public_key: Buffer.from(node.key, 'hex').toString('base64'),
        preshared_key: crypto.randomBytes(32).toString('base64')
      });
    assert.ok(profile.status >= 400 && profile.status < 500, JSON.stringify(profile.body));
  });

  it('does not rotate the key of a device that was added in the console', async () => {
    const node = await join();
    const added = await request(app)
      .post('/api/nodes')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'by hand', role: 'CLIENT_ORIGIN', public_key: nodeKey() });
    assert.strictEqual((await ask({ id: added.body.node.id }, adminToken)).body.code, 'rotation_unsupported');
    await pool.query("UPDATE nodes SET device_kind = 'profile' WHERE id = $1", [node.id]);
    const res = await control('/rotate-key', node, await rotation(node, nodeKey()));
    assert.strictEqual(res.body.code, 'rotation_unsupported');
  });
});
